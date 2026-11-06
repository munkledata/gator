// gator-rcs-spike is a THROWAWAY Phase-0 validation program for the RCS bridge
// plan (docs/RCS_BRIDGE_PLAN.md, Prompt 1). It pairs with Google Messages via
// Gaia cookie pairing, persists the libgm AuthData session, listens to the
// event stream, lists conversations, and can send a text — nothing more. It is
// deliberately un-abstracted; productizing is Prompt 2's job.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"go.mau.fi/util/exhttp"
)

const (
	sessionFile = "session.json"
	cookiesFile = "cookies.txt"
)

var (
	log  zerolog.Logger
	cli  *libgm.Client
	sess libgm.AuthData
)

func main() {
	log = zerolog.New(zerolog.NewConsoleWriter(func(w *zerolog.ConsoleWriter) {
		w.Out = os.Stdout
		w.TimeFormat = time.Stamp
	})).Level(zerolog.DebugLevel).With().Timestamp().Logger()

	paired, err := loadOrPair()
	if err != nil {
		log.Fatal().Err(err).Msg("Startup failed")
	}

	// Give the (re)connect a moment, then show the conversation list.
	go func() {
		time.Sleep(3 * time.Second)
		printConversations()
	}()

	if paired {
		log.Info().Msg("Resumed existing session (no re-pair). Connecting...")
	}
	runREPL()
}

// loadOrPair resumes session.json if present, otherwise runs Gaia pairing from
// cookies.txt. Returns true if it resumed an existing session.
func loadOrPair() (bool, error) {
	f, err := os.Open(sessionFile)
	if err == nil {
		defer f.Close()
		if decErr := json.NewDecoder(f).Decode(&sess); decErr != nil {
			return false, fmt.Errorf("failed to decode %s: %w", sessionFile, decErr)
		}
		cli = libgm.NewClient(&sess, nil, log, exhttp.ClientSettings{})
		cli.SetEventHandler(evtHandler)
		log.Info().Msg("Loaded session.json — connecting without re-pairing")
		if err := cli.Connect(context.Background()); err != nil {
			return false, fmt.Errorf("failed to connect with saved session: %w", err)
		}
		return true, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("failed to open %s: %w", sessionFile, err)
	}

	// No session — pair from cookies.
	return false, doPairing()
}

func doPairing() error {
	raw, err := os.ReadFile(cookiesFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			printCookieInstructions()
			os.Exit(1)
		}
		return fmt.Errorf("failed to read %s: %w", cookiesFile, err)
	}
	cookies, missing, err := parseCookies(string(raw))
	if err != nil {
		fmt.Println()
		fmt.Printf("Could not parse %s: %v\n\n", cookiesFile, err)
		printCookieInstructions()
		os.Exit(1)
	}
	if len(missing) > 0 {
		log.Warn().Strs("missing", missing).
			Msg("Some required cookies are missing — pairing will likely fail. Re-capture the cookies.")
	}
	log.Info().Int("cookie_count", len(cookies)).Msg("Parsed cookies from cookies.txt")

	sess = *libgm.NewAuthData()
	sess.SetCookies(cookies)
	cli = libgm.NewClient(&sess, nil, log, exhttp.ClientSettings{})
	cli.SetEventHandler(evtHandler)

	fmt.Println("\nStarting Gaia pairing — make sure the phone is in")
	fmt.Print("Settings -> Device pairing -> Google Account pairing mode.\n\n")

	err = cli.DoGaiaPairing(context.Background(), func(emoji string) {
		fmt.Println()
		fmt.Println("========================================")
		fmt.Printf("   TAP THIS EMOJI ON YOUR PHONE:  %s\n", emoji)
		fmt.Println("========================================")
		fmt.Println()
	})
	if err != nil {
		return explainPairErr(err)
	}
	saveSession()
	log.Info().Msg("Pairing complete — session.json written")
	return nil
}

func explainPairErr(err error) error {
	switch {
	case errors.Is(err, libgm.ErrNoCookies):
		return fmt.Errorf("no cookies were supplied — check cookies.txt")
	case errors.Is(err, libgm.ErrNoDevicesFound):
		return fmt.Errorf("no paired-able device found: put the phone in " +
			"Settings -> Device pairing -> Google Account pairing mode BEFORE running, " +
			"and confirm this Google account is signed in on the phone")
	case errors.Is(err, libgm.ErrIncorrectEmoji):
		return fmt.Errorf("wrong emoji tapped on the phone — re-run and tap the emoji shown above")
	case errors.Is(err, libgm.ErrPairingCancelled):
		return fmt.Errorf("pairing was cancelled on the phone")
	case errors.Is(err, libgm.ErrPairingTimeout), errors.Is(err, libgm.ErrPairingInitTimeout):
		return fmt.Errorf("pairing timed out — tap the emoji quickly after it appears; re-run to retry")
	case errors.Is(err, libgm.ErrHadMultipleDevices):
		return fmt.Errorf("this Google account has multiple phones; libgm picked the most-recent one and it "+
			"did not respond. Set GaiaHackyDeviceSwitcher / unpair other phones, or make the target phone the "+
			"most-recently-active Messages device, then re-run (underlying error: %w)", err)
	default:
		return fmt.Errorf("pairing failed: %w", err)
	}
}

func saveSession() {
	f, err := os.OpenFile(sessionFile, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		log.Err(err).Msg("Failed to open session.json for writing")
		return
	}
	defer f.Close()
	if err := json.NewEncoder(f).Encode(&sess); err != nil {
		log.Err(err).Msg("Failed to encode session.json")
	}
}

// runREPL reads stdin commands until quit/EOF/SIGINT, then shuts down cleanly.
func runREPL() {
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)

	input := make(chan string)
	go func() {
		defer close(input)
		scan := bufio.NewScanner(os.Stdin)
		scan.Buffer(make([]byte, 0, 64*1024), 1<<20)
		for scan.Scan() {
			if line := strings.TrimSpace(scan.Text()); line != "" {
				input <- line
			}
		}
	}()

	fmt.Print("\nCommands: send <conversationID> <text...> | convs | quit\n\n")
	defer shutdown()
	for {
		select {
		case <-sig:
			log.Info().Msg("Signal received — shutting down")
			return
		case line, ok := <-input:
			if !ok {
				log.Info().Msg("Stdin closed — exiting")
				return
			}
			fields := strings.Fields(line)
			switch fields[0] {
			case "quit", "exit":
				return
			case "convs":
				printConversations()
			case "send":
				if len(fields) < 3 {
					fmt.Println("usage: send <conversationID> <text...>")
					continue
				}
				doSend(fields[1], strings.Join(fields[2:], " "))
			default:
				fmt.Printf("unknown command %q (send | convs | quit)\n", fields[0])
			}
		}
	}
}

func shutdown() {
	if cli != nil {
		cli.Disconnect()
	}
	saveSession()
	log.Info().Msg("Disconnected, session flushed. Bye.")
}

func printConversations() {
	resp, err := cli.ListConversations(context.Background(), &gmproto.ListConversationsRequest{Count: 20, Folder: gmproto.ListConversationsRequest_INBOX})
	if err != nil {
		log.Err(err).Msg("ListConversations failed")
		return
	}
	convs := resp.GetConversations()
	fmt.Printf("\n=== Conversations (%d) ===\n", len(convs))
	fmt.Printf("%-38s  %-4s  %-24s  %s\n", "CONVERSATION ID", "TYPE", "NAME", "LAST MESSAGE")
	fmt.Println(strings.Repeat("-", 110))
	for _, c := range convs {
		fmt.Printf("%-38s  %-4s  %-24s  %s\n",
			trunc(c.GetConversationID(), 38),
			convTypeLabel(c.GetType()),
			trunc(c.GetName(), 24),
			trunc(oneLine(c.GetLatestMessage().GetDisplayContent()), 40),
		)
	}
	fmt.Println()
}

func doSend(convID, text string) {
	conv, err := cli.GetConversation(context.Background(), convID)
	if err != nil {
		log.Err(err).Str("conv", convID).Msg("Could not look up conversation before sending")
		return
	}
	tmpID := uuid.NewString()
	req := &gmproto.SendMessageRequest{
		ConversationID: convID,
		MessagePayload: &gmproto.MessagePayload{
			TmpID:          tmpID,
			TmpID2:         tmpID,
			ConversationID: convID,
			ParticipantID:  conv.GetDefaultOutgoingID(),
			MessageInfo: []*gmproto.MessageInfo{{
				Data: &gmproto.MessageInfo_MessageContent{
					MessageContent: &gmproto.MessageContent{Content: text},
				},
			}},
		},
		SIMPayload: conv.GetSimCard().GetSIMData().GetSIMPayload(),
		TmpID:      tmpID,
	}
	resp, err := cli.SendMessage(context.Background(), req)
	if err != nil {
		log.Err(err).Str("conv", convID).Msg("SendMessage failed")
		return
	}
	log.Info().
		Str("conv", convID).
		Str("status", resp.GetStatus().String()).
		Str("type", convTypeLabel(conv.GetType())).
		Msg("Send result")
}

// evtHandler logs EVERY event: the Go type name plus a compact JSON of the
// fields that matter for de-risking (conversation ID, sender, text, SMS/RCS type).
func evtHandler(rawEvt any) {
	typeName := fmt.Sprintf("%T", rawEvt)
	switch evt := rawEvt.(type) {
	case *libgm.WrappedMessage:
		logJSON(typeName, "Message event", map[string]any{
			"conversationID": evt.GetConversationID(),
			"messageID":      evt.GetMessageID(),
			"sender":         senderOf(evt.Message),
			"text":           messageText(evt.Message),
			"type":           msgTypeLabel(evt.GetType()),
			"rawType":        evt.GetType(),
			"status":         evt.GetMessageStatus().GetStatus().String(),
			"isOld":          evt.IsOld,
		})
	case *gmproto.Conversation:
		logJSON(typeName, "Conversation event", map[string]any{
			"conversationID": evt.GetConversationID(),
			"name":           evt.GetName(),
			"type":           convTypeLabel(evt.GetType()),
			"unread":         evt.GetUnread(),
			"lastMessage":    oneLine(evt.GetLatestMessage().GetDisplayContent()),
		})
	case *gmproto.TypingData:
		logJSON(typeName, "Typing event", map[string]any{
			"conversationID": evt.GetConversationID(),
			"typingType":     evt.GetType().String(),
		})
	case *gmproto.UserAlertEvent:
		logJSON(typeName, "User alert", map[string]any{
			"alertType": evt.GetAlertType().String(),
		})
	case *events.PairSuccessful:
		log.Info().Str("type", typeName).Str("phone_id", evt.PhoneID).Msg("Pair successful")
		saveSession()
	case *events.ClientReady:
		logJSON(typeName, "Client ready", map[string]any{
			"sessionID":     evt.SessionID,
			"conversations": len(evt.Conversations),
		})
	case *events.PhoneNotResponding:
		log.Warn().Str("type", typeName).Msg("Phone not responding (offline?)")
	case *events.PhoneRespondingAgain:
		log.Info().Str("type", typeName).Msg("Phone responding again")
	case *events.AuthTokenRefreshed:
		log.Debug().Str("type", typeName).Msg("Auth token refreshed")
		saveSession()
	case *events.ListenFatalError:
		log.Error().Str("type", typeName).Err(evt.Error).Msg("Fatal listen error")
	case *events.ListenTemporaryError:
		log.Warn().Str("type", typeName).Err(evt.Error).Msg("Temporary listen error")
	case *events.GaiaLoggedOut:
		log.Error().Str("type", typeName).Msg("Gaia logged out — cookies/session expired, re-pair or refresh cookies")
	default:
		log.Debug().Str("type", typeName).Any("data", evt).Msg("Event")
	}
}

func logJSON(typeName, msg string, fields map[string]any) {
	b, _ := json.Marshal(fields)
	log.Info().Str("type", typeName).RawJSON("fields", b).Msg(msg)
}

// ---- helpers ----

func messageText(m *gmproto.Message) string {
	var sb strings.Builder
	for _, info := range m.GetMessageInfo() {
		if c := info.GetMessageContent().GetContent(); c != "" {
			if sb.Len() > 0 {
				sb.WriteByte(' ')
			}
			sb.WriteString(c)
		}
	}
	return oneLine(sb.String())
}

func senderOf(m *gmproto.Message) string {
	if p := m.GetSenderParticipant(); p != nil {
		if p.GetIsMe() {
			return "me"
		}
		if n := p.GetFullName(); n != "" {
			return n
		}
	}
	return m.GetParticipantID()
}

// msgTypeLabel maps the Message.type int (1=sms, 2/3=mms, 4=rcs) to a label.
func msgTypeLabel(t int64) string {
	switch t {
	case 1:
		return "SMS"
	case 2, 3:
		return "MMS"
	case 4:
		return "RCS"
	default:
		return fmt.Sprintf("type%d", t)
	}
}

func convTypeLabel(t gmproto.ConversationType) string {
	switch t {
	case gmproto.ConversationType_SMS:
		return "SMS"
	case gmproto.ConversationType_RCS:
		return "RCS"
	default:
		return "?"
	}
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func trunc(s string, n int) string {
	if len(s) <= n {
		return s
	}
	if n <= 1 {
		return s[:n]
	}
	return s[:n-1] + "…"
}

func printCookieInstructions() {
	fmt.Print(`
No ` + cookiesFile + ` found and no existing session.json to resume.

To pair, this spike needs your Google Messages web cookies in a file named
"` + cookiesFile + `" in this directory. Capture them like this:

  1. Put the PHONE into pairing mode:
        Settings -> Device pairing -> Google Account pairing
     (leave this screen open on the phone).

  2. On your computer, open a PRIVATE / INCOGNITO window.
     Prefer FIREFOX — Chrome's DBSC (device-bound session credentials) can make
     the copied cookies unusable.

  3. Go to https://messages.google.com/web and sign in with the SAME Google
     account that is on the phone. Wait for the QR/pair screen to load.

  4. Open DevTools -> Network tab. Reload the page. Click any request to
     messages.google.com, right-click it -> Copy -> "Copy as cURL".

  5. Paste that into a file called "` + cookiesFile + `" next to this program.
     (A raw "Cookie: SID=...; HSID=...; ..." header line also works.)

  6. CLOSE the incognito window WITHOUT logging out (do not click sign-out —
     that invalidates the cookies).

  7. Re-run this program. It will print an emoji; tap the matching one on the
     phone. On success it writes session.json and you never need cookies again.

Required cookies: SID, HSID, SSID, OSID, APISID, SAPISID (plus any __Secure-* extras).

`)
}
