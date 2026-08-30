# UI icon provenance

The dashboard vendors only the 46 SVG glyphs it uses in `packages/ui/index.html`: 36 symbols rendered
through `packages/ui/src/app/components/UiIcon.tsx` and 10 navigation symbols. They were extracted
from `react-icons` 4.12.0 without changing their geometry, then moved from executable JavaScript into
the existing same-document SVG sprite. The local component supplies size, color, SVG properties, and
decorative accessibility defaults. This removes the runtime package while keeping the rendered icons
and their origins reviewable.

| Prefix | Upstream icon set | License | Glyphs used |
|---|---|---|---|
| `Ai` | [Ant Design Icons](https://github.com/ant-design/ant-design-icons) | MIT | 13 |
| `Bi` | [Boxicons](https://github.com/atisawd/boxicons) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | 4 |
| `Bs` | [Bootstrap Icons](https://github.com/twbs/icons) | MIT | 12 |
| `Fa` | [Font Awesome Free](https://fontawesome.com/) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | 1 |
| `Fi` | [Feather](https://github.com/feathericons/feather) | MIT | 8 |
| `Go` | [GitHub Octicons](https://github.com/primer/octicons) | MIT | 1 |
| `Io` | [Ionicons](https://github.com/ionic-team/ionicons) | MIT | 2 |
| `Md` | [Material Design Icons](https://github.com/google/material-design-icons) | Apache-2.0 | 2 |
| `Ri` | [Remix Icon](https://github.com/Remix-Design/RemixIcon) | Apache-2.0 | 1 |
| `Vsc` | [VS Code Codicons](https://github.com/microsoft/vscode-codicons) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | 2 |

The extraction layer itself came from [React Icons](https://github.com/react-icons/react-icons),
copyright 2018 kamijin_fanta, under the MIT License. The original React Icons license record states
that each glyph remains governed by its upstream icon-set license; the table above preserves those
attributions and records that the only modification was packaging the same SVG geometry as static
`<symbol>` elements.

The MIT and Apache-2.0 license expressions are part of the repository's reviewed dependency-license
policy. The linked CC BY 4.0 records provide the author/source and license references for the three
attributed families. Full notices ship with the packaged app in
`packages/server/appResources/THIRD_PARTY_NOTICES.txt`.
