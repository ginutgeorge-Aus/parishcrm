// crm/no-bare-action-state: a component that calls React's `useActionState` and
// renders uncontrolled inputs (`defaultValue` / `defaultChecked`) loses what the
// user typed whenever the action returns an error, because React 19 resets the
// form to its defaults after every form action (audit idea 109b). Use
// `useKeepFormValues` (settings forms that read `keep(...)`) or `useRetainedForm`
// (submit through onSubmit so the form is never reset) from
// src/components/shared/ instead.
//
// Detection is per file: it reports each `useActionState` call when the file
// also has a JSX `defaultValue` / `defaultChecked` attribute and never calls
// either retaining hook. Hook files themselves have no such attribute, so they
// are not flagged. eslint.config.mjs runs it at "warn" because the legacy sites
// predate the rule; new code should not add to the warnings.
//
// CommonJS for the same reason as rawPalette.cjs: eslint.config.mjs imports it
// and Jest require()s it directly.
"use strict"

const RETAINING_HOOKS = new Set(["useKeepFormValues", "useRetainedForm"])
const DEFAULT_ATTRS = new Set(["defaultValue", "defaultChecked"])

/** @type {import("eslint").Rule.RuleModule} */
const rule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow bare useActionState in forms with defaultValue inputs" },
    schema: [],
    messages: {
      bare:
        "useActionState with defaultValue inputs drops the user's typed values when the action returns an error. Use useKeepFormValues or useRetainedForm from @/components/shared.",
    },
  },
  create(context) {
    /** @type {any[]} */
    const actionStateCalls = []
    let hasDefaultAttr = false
    let usesRetainingHook = false
    // Local names bound to useActionState (aliased imports) and to the retaining
    // hooks. Unaliased names always count, so files that do not import them
    // through a named import (re-exports, test doubles) behave as before.
    const actionStateNames = new Set(["useActionState"])
    const retainingNames = new Set(RETAINING_HOOKS)
    return {
      ImportDeclaration(node) {
        for (const spec of node.specifiers) {
          if (spec.type !== "ImportSpecifier") continue
          const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value
          if (imported === "useActionState") actionStateNames.add(spec.local.name)
          else if (RETAINING_HOOKS.has(imported)) retainingNames.add(spec.local.name)
        }
      },
      CallExpression(node) {
        const callee = node.callee
        if (callee.type === "Identifier") {
          if (actionStateNames.has(callee.name)) actionStateCalls.push(node)
          else if (retainingNames.has(callee.name)) usesRetainingHook = true
        } else if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
          if (callee.property.name === "useActionState") actionStateCalls.push(node)
          else if (RETAINING_HOOKS.has(callee.property.name)) usesRetainingHook = true
        }
      },
      JSXAttribute(node) {
        if (node.name.type === "JSXIdentifier" && DEFAULT_ATTRS.has(node.name.name)) hasDefaultAttr = true
      },
      "Program:exit"() {
        if (!hasDefaultAttr || usesRetainingHook) return
        for (const node of actionStateCalls) context.report({ node, messageId: "bare" })
      },
    }
  },
}

module.exports = { rule }
