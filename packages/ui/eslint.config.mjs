import eslintReact from "@eslint-react/eslint-plugin";
import jsxA11y from "eslint-plugin-jsx-a11y-x";

import { createTypeScriptBaseline, globals, prettierCompatibility } from "../../config/eslint/shared.mjs";

const sourceFiles = ["src/**/*.{js,jsx,mjs,ts,tsx}"];
const typescriptFiles = ["src/**/*.{ts,tsx}"];
const jsxFiles = ["src/**/*.{jsx,tsx}"];
const reactRecommended = eslintReact.configs["recommended-typescript"];
const accessibilityRecommended = jsxA11y.configs.recommended;

const nativeFormControls = new Set(["input", "select", "textarea"]);

function jsxAttribute(openingElement, name) {
    return openingElement.attributes.find(
        attribute =>
            attribute.type === "JSXAttribute" && attribute.name.type === "JSXIdentifier" && attribute.name.name === name
    );
}

function jsxElementName(openingElement) {
    return openingElement.name.type === "JSXIdentifier" ? openingElement.name.name : undefined;
}

function staticString(attribute) {
    const initializer = attribute?.value;
    if (!initializer) return undefined;
    if (initializer.type === "Literal" && typeof initializer.value === "string") return initializer.value;
    if (initializer.type !== "JSXExpressionContainer") return undefined;

    const expression = initializer.expression;
    if (expression.type === "Literal" && typeof expression.value === "string") return expression.value;
    if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
        return expression.quasis[0]?.value.cooked;
    }
    return undefined;
}

function associationKey(attribute, sourceCode) {
    const value = staticString(attribute);
    if (value !== undefined) return value.trim() === "" ? undefined : `literal:${value}`;

    const initializer = attribute?.value;
    if (initializer?.type !== "JSXExpressionContainer") return undefined;
    const expression = initializer.expression;
    if (expression.type === "JSXEmptyExpression") return undefined;
    if (expression.type === "Identifier" && (expression.name === "undefined" || expression.name === "null")) {
        return undefined;
    }
    return `expression:${sourceCode.getText(expression)}`;
}

function hasNonEmptyAttribute(openingElement, name) {
    const attribute = jsxAttribute(openingElement, name);
    if (!attribute?.value) return false;

    const value = staticString(attribute);
    if (value !== undefined) return value.trim() !== "";
    if (attribute.value.type !== "JSXExpressionContainer") return false;

    const expression = attribute.value.expression;
    if (expression.type === "JSXEmptyExpression" || expression.type === "JSXExpressionContainer") return false;
    if (expression.type === "Literal") return expression.value !== null && expression.value !== "";
    return !(expression.type === "Identifier" && (expression.name === "undefined" || expression.name === "null"));
}

function rendersAsLabel(openingElement) {
    return (
        jsxElementName(openingElement) === "label" ||
        staticString(jsxAttribute(openingElement, "component")) === "label"
    );
}

function isHiddenControl(openingElement) {
    if (jsxElementName(openingElement) === "input" && staticString(jsxAttribute(openingElement, "type")) === "hidden") {
        return true;
    }

    const hidden = jsxAttribute(openingElement, "hidden");
    if (hidden && (!hidden.value || staticString(hidden) === "true")) return true;
    const ariaHidden = jsxAttribute(openingElement, "aria-hidden");
    if (staticString(ariaHidden) === "true") return true;
    if (
        ariaHidden?.value?.type === "JSXExpressionContainer" &&
        ariaHidden.value.expression.type === "Literal" &&
        ariaHidden.value.expression.value === true
    ) {
        return true;
    }

    const style = jsxAttribute(openingElement, "style")?.value;
    const styleExpression = style?.type === "JSXExpressionContainer" ? style.expression : undefined;
    if (styleExpression?.type !== "ObjectExpression") return false;
    return styleExpression.properties.some(property => {
        if (property.type !== "Property" || property.computed) return false;
        const key = property.key.type === "Identifier" ? property.key.name : property.key.value;
        const value = property.value.type === "Literal" ? property.value.value : undefined;
        return (key === "display" && value === "none") || (key === "visibility" && value === "hidden");
    });
}

const nativeControlHasAssociatedLabel = {
    meta: {
        type: "problem",
        docs: {
            description: "Require native form controls to have a statically identifiable accessible label."
        },
        schema: [],
        messages: {
            missingLabel:
                "A native form control needs aria-label, aria-labelledby, a wrapping label, or a label with matching htmlFor/id."
        }
    },
    create(context) {
        const sourceCode = context.sourceCode;
        const labelTargetsByScope = new Map();
        const controls = [];

        function associationScope(node) {
            let scope = sourceCode.getScope(node);
            while (scope.upper && scope.type !== "function" && scope.type !== "module") {
                scope = scope.upper;
            }
            return scope;
        }

        return {
            JSXOpeningElement(node) {
                if (rendersAsLabel(node)) {
                    const target = associationKey(jsxAttribute(node, "htmlFor"), sourceCode);
                    if (target) {
                        const scope = associationScope(node);
                        const targets = labelTargetsByScope.get(scope) ?? new Set();
                        targets.add(target);
                        labelTargetsByScope.set(scope, targets);
                    }
                }

                if (!nativeFormControls.has(jsxElementName(node)) || isHiddenControl(node)) return;
                controls.push(node);
            },
            "Program:exit"() {
                for (const control of controls) {
                    if (
                        hasNonEmptyAttribute(control, "aria-label") ||
                        hasNonEmptyAttribute(control, "aria-labelledby")
                    ) {
                        continue;
                    }

                    const nestedInLabel = sourceCode
                        .getAncestors(control)
                        .some(ancestor => ancestor.type === "JSXElement" && rendersAsLabel(ancestor.openingElement));
                    if (nestedInLabel) continue;

                    const controlId = associationKey(jsxAttribute(control, "id"), sourceCode);
                    if (controlId && labelTargetsByScope.get(associationScope(control))?.has(controlId)) continue;

                    context.report({ node: control, messageId: "missingLabel" });
                }
            }
        };
    }
};

const localAccessibilityPlugin = {
    meta: { name: "@bluebubbles/eslint-plugin-ui-accessibility" },
    rules: {
        "native-control-has-associated-label": nativeControlHasAssociatedLabel
    }
};

export default [
    ...createTypeScriptBaseline({
        files: sourceFiles,
        typescriptFiles,
        environmentGlobals: globals.browser
    }),
    {
        ...reactRecommended,
        name: "gator/ui/react",
        // Hooks and Web API rules also apply to `.ts` hook modules, not only JSX render files.
        files: sourceFiles,
        rules: {
            ...reactRecommended.rules,
            // Existing UI effects intentionally synchronize async and external state. The remaining
            // rules below prescribe naming or React 19 style rather than finding correctness bugs.
            "@eslint-react/naming-convention-ref-name": "off",
            "@eslint-react/no-context-provider": "off",
            "@eslint-react/no-unnecessary-use-prefix": "off",
            "@eslint-react/no-use-context": "off",
            "@eslint-react/set-state-in-effect": "off",
            "@eslint-react/use-state": "off",
            // Dependency omissions can create stale closures, so keep this as a failing gate.
            "@eslint-react/exhaustive-deps": "error"
        }
    },
    {
        ...accessibilityRecommended,
        name: "gator/ui/accessibility",
        files: jsxFiles,
        plugins: {
            ...accessibilityRecommended.plugins,
            "gator-a11y": localAccessibilityPlugin
        },
        rules: {
            ...accessibilityRecommended.rules,
            "jsx-a11y-x/control-has-associated-label": [
                "error",
                {
                    controlComponents: ["ActionIcon"],
                    // The local rule below understands wrapping and external labels. The generic
                    // rule cannot infer those native-control associations without false positives.
                    ignoreElements: ["audio", "canvas", "embed", "input", "select", "textarea", "tr", "video"],
                    ignoreRoles: [
                        "grid",
                        "listbox",
                        "menu",
                        "menubar",
                        "radiogroup",
                        "row",
                        "tablist",
                        "toolbar",
                        "tree",
                        "treegrid"
                    ],
                    depth: 5
                }
            ],
            "gator-a11y/native-control-has-associated-label": "error"
        }
    },
    {
        name: "gator/ui-test-accessibility-exceptions",
        files: ["src/**/*.test.{jsx,tsx}"],
        rules: {
            // Focus-restoration tests use autoFocus only to establish an outside starting target.
            // Production JSX remains subject to the accessibility recommendation.
            "jsx-a11y-x/no-autofocus": "off"
        }
    },
    {
        name: "gator/ui-typescript-exceptions",
        files: typescriptFiles,
        rules: {
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-non-null-assertion": "off"
        }
    },
    prettierCompatibility
];
