import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import ts from "typescript";
import { UI_ROUTES } from "../packages/ui/src/app/linkManifest.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uiRoot = path.join(repoRoot, "packages/ui");
// `parserOptions.project` requires a path already included in the UI TypeScript project. ESLint
// analyzes the supplied string only; it never reads from or writes to this real source file.
const lintProbePath = path.join(uiRoot, "src", "app", "components", "ImageFromData.tsx");

function messagesForRule(result, ruleId) {
    return result.messages.filter(message => message.ruleId === ruleId);
}

function productionTsxFiles(root) {
    const pending = [root];
    const files = [];
    while (pending.length > 0) {
        const current = pending.pop();
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            if (entry.isDirectory()) pending.push(absolute);
            else if (entry.isFile() && entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx")) {
                files.push(absolute);
            }
        }
    }
    return files.sort();
}

function stringAttribute(opening, name) {
    const attribute = opening.attributes.properties.find(
        property => ts.isJsxAttribute(property) && property.name.getText() === name
    );
    if (!attribute || !ts.isJsxAttribute(attribute) || !attribute.initializer) return undefined;
    if (ts.isStringLiteral(attribute.initializer)) return attribute.initializer.text;
    if (
        ts.isJsxExpression(attribute.initializer) &&
        attribute.initializer.expression &&
        (ts.isStringLiteral(attribute.initializer.expression) ||
            ts.isNoSubstitutionTemplateLiteral(attribute.initializer.expression))
    ) {
        return attribute.initializer.expression.text;
    }
    return undefined;
}

const activationAttributes = new Set(["onClick", "onDoubleClick", "onMouseDown", "onPointerDown"]);
const semanticActivationTags = new Set([
    "a",
    "button",
    "input",
    "select",
    "summary",
    "textarea",
    "ActionIcon",
    "Button",
    "Burger",
    "Menu.Item",
    "RouterLink"
]);

function activationViolations(source, fileLabel) {
    const syntaxTree = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const violations = [];
    const visit = node => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const handlers = node.attributes.properties
                .filter(property => ts.isJsxAttribute(property))
                .map(property => property.name.getText(syntaxTree))
                .filter(name => activationAttributes.has(name));
            if (handlers.length > 0) {
                const tag = node.tagName.getText(syntaxTree);
                if (!semanticActivationTags.has(tag)) {
                    const line = syntaxTree.getLineAndCharacterOfPosition(node.getStart(syntaxTree)).line + 1;
                    violations.push(`${fileLabel}:${line} ${tag} ${handlers.join(",")}`);
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(syntaxTree);
    return violations;
}

function pageTitleViolations(source, fileLabel) {
    const syntaxTree = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const componentName = path.basename(fileLabel, ".tsx");
    const components = syntaxTree.statements
        .filter(statement => ts.isVariableStatement(statement) &&
            statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
        .flatMap(statement => statement.declarationList.declarations)
        .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === componentName);
    assert.equal(components.length, 1, `${fileLabel} must expose one named screen component`);
    const component = components[0].initializer;
    assert.ok(component && ts.isArrowFunction(component) && ts.isBlock(component.body),
        `${fileLabel} screen must have a reviewable function body`);

    // A screen can reuse a local JSX header. Only const JSX bindings are admitted, not arbitrary
    // helper calls or mutable variables whose rendered heading cannot be established here.
    const unwrap = node => ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
    const localJsx = new Map();
    for (const statement of component.body.statements) {
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
            const initializer = unwrap(declaration.initializer);
            if (ts.isJsxElement(initializer) || ts.isJsxSelfClosingElement(initializer) || ts.isJsxFragment(initializer)) {
                localJsx.set(declaration.name.text, initializer);
            }
        }
    }

    const returns = [];
    const collectReturns = node => {
        if (ts.isFunctionLike(node)) return; // Effect cleanups and row/render callbacks are not screen returns.
        if (ts.isReturnStatement(node)) returns.push(node);
        else ts.forEachChild(node, collectReturns);
    };
    collectReturns(component.body);
    assert.ok(returns.length > 0, `${fileLabel} screen must return JSX`);

    return returns.flatMap(statement => {
        let count = 0;
        let unconditionalCount = 0;
        const visit = (node, unconditional, bindings = new Set()) => {
            if (!node) return;
            if (ts.isParenthesizedExpression(node) || ts.isJsxExpression(node)) {
                visit(node.expression, unconditional, bindings);
            } else if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
                const opening = ts.isJsxElement(node) ? node.openingElement : node;
                if (opening.tagName.getText(syntaxTree) === "PageTitle") {
                    count += 1;
                    if (unconditional) unconditionalCount += 1;
                }
                if (ts.isJsxElement(node)) node.children.forEach(child => visit(child, unconditional, bindings));
            } else if (ts.isJsxFragment(node)) {
                node.children.forEach(child => visit(child, unconditional, bindings));
            } else if (ts.isIdentifier(node) && localJsx.has(node.text) && !bindings.has(node.text)) {
                visit(localJsx.get(node.text), unconditional, new Set([...bindings, node.text]));
            } else {
                // A conditional expression or callback cannot provide an always-present title.
                ts.forEachChild(node, child => visit(child, false, bindings));
            }
        };
        visit(statement.expression, true);
        if (count === 1 && unconditionalCount === 1) return [];
        const line = syntaxTree.getLineAndCharacterOfPosition(statement.getStart(syntaxTree)).line + 1;
        return [`${fileLabel}:${line} returns ${count} PageTitle elements (${unconditionalCount} unconditional)`];
    });
}

test("UI lint rejects unlabeled native and Mantine-style interactive controls", async () => {
    const eslint = new ESLint({ cwd: uiRoot });
    const [invalid] = await eslint.lintText(
        `
      export const InvalidControls = () => (
        <>
          <button type="button" />
          <ActionIcon />
          <input />
          <textarea />
          <select />
        </>
      );
    `,
        { filePath: lintProbePath }
    );

    const failures = messagesForRule(invalid, "jsx-a11y-x/control-has-associated-label");
    assert.equal(failures.length, 2);
    assert.ok(failures.every(failure => failure.severity === 2));

    const nativeFailures = messagesForRule(invalid, "gator-a11y/native-control-has-associated-label");
    assert.equal(nativeFailures.length, 3);
    assert.ok(nativeFailures.every(failure => failure.severity === 2));

    const [valid] = await eslint.lintText(
        `
      export const LabeledControls = () => (
        <>
          <button type="button">Save</button>
          <ActionIcon aria-label="Refresh" />
          <input aria-label="Search" />
          <span id="notes-label">Notes</span>
          <textarea aria-labelledby="notes-label" />
          <label>
            Description
            <textarea />
          </label>
          <select id="priority">
            <option>High</option>
          </select>
          <label htmlFor="priority">Priority</label>
        </>
      );
    `,
        { filePath: lintProbePath }
    );
    assert.deepEqual(messagesForRule(valid, "jsx-a11y-x/control-has-associated-label"), []);
    assert.deepEqual(messagesForRule(valid, "gator-a11y/native-control-has-associated-label"), []);

    const [crossComponent] = await eslint.lintText(
        `
      export const LabelInOneComponent = () => <label htmlFor="shared-control">Name</label>;
      export const ControlInAnotherComponent = () => <input id="shared-control" />;
    `,
        { filePath: lintProbePath }
    );
    assert.equal(
        messagesForRule(crossComponent, "gator-a11y/native-control-has-associated-label").length,
        1,
        "a label in a different component must not satisfy the control"
    );
});

test("production button controls declare their native type explicitly", () => {
    const controlledTags = new Set(["ActionIcon", "Button", "Burger", "Menu.Item"]);
    const violations = [];

    for (const file of productionTsxFiles(path.join(uiRoot, "src", "app"))) {
        const source = fs.readFileSync(file, "utf8");
        const syntaxTree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const visit = node => {
            if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
                const tag = node.tagName.getText(syntaxTree);
                const componentAttribute = node.attributes.properties.find(
                    property => ts.isJsxAttribute(property) && property.name.getText(syntaxTree) === "component"
                );
                const componentExpression =
                    componentAttribute &&
                    ts.isJsxAttribute(componentAttribute) &&
                    componentAttribute.initializer &&
                    ts.isJsxExpression(componentAttribute.initializer)
                        ? componentAttribute.initializer.expression?.getText(syntaxTree)
                        : undefined;
                const rendersAsAnchor =
                    tag === "Button" &&
                    (stringAttribute(node, "component") === "a" || componentExpression === "RouterLink");
                if (controlledTags.has(tag) && !rendersAsAnchor && stringAttribute(node, "type") === undefined) {
                    const line = syntaxTree.getLineAndCharacterOfPosition(node.getStart(syntaxTree)).line + 1;
                    violations.push(`${path.relative(repoRoot, file)}:${line} ${tag}`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(syntaxTree);
    }

    assert.deepEqual(violations, [], "buttons must not become accidental form submitters when moved inside a form");
});

test("production activation handlers stay on semantic controls", () => {
    assert.deepEqual(
        activationViolations(
            `
        export const Controls = () => (
          <>
            <Box onClick={() => undefined}>Unsafe</Box>
            <Button type="button" onClick={() => undefined}>Safe</Button>
            <Burger type="button" aria-label="Menu" onClick={() => undefined} />
          </>
        );
      `,
            "activation-fixture.tsx"
        ),
        ["activation-fixture.tsx:4 Box onClick"],
        "the guard fixture must prove that a clickable Mantine layout component is rejected"
    );

    const violations = productionTsxFiles(path.join(uiRoot, "src", "app")).flatMap(file =>
        activationViolations(fs.readFileSync(file, "utf8"), path.relative(repoRoot, file))
    );

    assert.deepEqual(
        violations,
        [],
        "put activation handlers on native controls or reviewed semantic components, not layout elements"
    );
});

test("production UI does not reuse unsupported Chakra size tokens", () => {
    const legacyTokens = new Set(["1xl", "2xl", "3xl", "4xl", "full", "xxs"]);
    const dimensionProps = new Set([
        "h",
        "height",
        "maw",
        "maxh",
        "maxw",
        "mb",
        "mh",
        "mih",
        "minh",
        "minw",
        "ml",
        "mr",
        "mt",
        "mw",
        "mx",
        "my",
        "p",
        "pb",
        "pl",
        "pr",
        "pt",
        "px",
        "py",
        "w",
        "width"
    ]);
    const violations = [];

    for (const file of productionTsxFiles(path.join(uiRoot, "src", "app"))) {
        const source = fs.readFileSync(file, "utf8");
        const syntaxTree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const visit = node => {
            if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
                for (const property of node.attributes.properties) {
                    if (!ts.isJsxAttribute(property)) continue;
                    const name = property.name.getText(syntaxTree);
                    const value = stringAttribute(node, name);
                    if (value === undefined) continue;
                    const invalid =
                        ((name === "fz" || name === "size" || dimensionProps.has(name)) && legacyTokens.has(value)) ||
                        (dimensionProps.has(name) && /^\d+$/.test(value));
                    if (invalid) {
                        const line = syntaxTree.getLineAndCharacterOfPosition(property.getStart(syntaxTree)).line + 1;
                        violations.push(`${path.relative(repoRoot, file)}:${line} ${name}=${value}`);
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(syntaxTree);
    }

    assert.deepEqual(
        violations,
        [],
        "use Mantine-supported sizes or explicit CSS dimensions instead of legacy Chakra tokens"
    );
});

test("route and walkthrough screens use the shared semantic page title", () => {
    assert.deepEqual(pageTitleViolations(`
        export const Screen = () => {
            const row = () => { return <div />; };
            const header = <PageTitle>Ready</PageTitle>;
            if (loading) return <main><PageTitle>Loading</PageTitle></main>;
            return <main>{header}{rows.map(row)}</main>;
        };
    `, "Screen.tsx"), []);
    for (const invalidReturn of [
        "<main />",
        "<main><PageTitle>One</PageTitle><PageTitle>Two</PageTitle></main>",
        "<main>{ready && <PageTitle>Conditional</PageTitle>}</main>"
    ]) {
        assert.equal(pageTitleViolations(`
            export const Screen = () => {
                const unusedHeader = <PageTitle>Not rendered</PageTitle>;
                if (loading) return ${invalidReturn};
                return <main><PageTitle>Ready</PageTitle></main>;
            };
        `, "Screen.tsx").length, 1, "each screen return must have exactly one unconditional title");
    }

    const layoutsRoot = path.join(uiRoot, "src", "app", "layouts");
    const screens = productionTsxFiles(layoutsRoot).filter(file => {
        const relative = path.relative(layoutsRoot, file);
        return (
            (/^[^/]+\/[^/]+Layout\.tsx$/.test(relative) && relative !== "walkthrough/WalkthroughLayout.tsx") ||
            /walkthrough\/[^/]+\/[^/]+Walkthrough\.tsx$/.test(relative)
        );
    });
    const violations = [];

    for (const file of screens) {
        const source = fs.readFileSync(file, "utf8");
        violations.push(...pageTitleViolations(source, path.relative(repoRoot, file)));
    }

    const walkthroughScreenCount = 6;
    assert.equal(
        screens.length,
        UI_ROUTES.length + walkthroughScreenCount,
        "screen inventory must stay aligned with the route manifest and walkthrough flow"
    );
    assert.deepEqual(violations, [], "every screen must expose exactly one semantic h1 through PageTitle");
});
