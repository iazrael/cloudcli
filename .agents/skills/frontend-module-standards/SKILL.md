---
name: frontend-module-standards
description: Enforce CloudCLI React/TypeScript frontend architecture rules for code and tests under `src/` (not `server/`).
---

# Frontend Module Standards

Apply these rules only to frontend code under `src/`. Preserve task scope: make touched and newly generated code compliant without unrelated repo-wide migrations.

## Inspect before editing

1. Identify the owning feature module (`src/modules/<feature>/`) and its barrel, components, hooks, contexts, utilities, state, API usage, and tests.
2. Search for existing shared types, utilities, constants, UI components, hooks, and contexts before adding a new definition.
3. Search for every consumer before moving a definition or changing a module's public exports.

## Imports & types

- Use `@/...` (alias for `src`) for **all** application-source imports, including within the same feature module. Never use relative paths (`./`, `../`, `../../`) for app code.
- Keep bare package specifiers for external dependencies (e.g., `react`, `react-router-dom`).
- Use `type` aliases instead of `interface` everywhere in frontend code (props, context, state, API data); convert directly touched interfaces when in scope.
- Always use `import type` and `export type` (including barrels: `export type { Session }`).

## Feature module layout & exports

Place every feature in `src/modules/<feature>/` (`.ts` for non-JSX, `.tsx` for JSX; no JS files; no `view/` directories). Create only the subdirectories needed:

```text
src/modules/<feature>/
|-- index.ts              # public API barrel only; never expose module-private internals
|-- FeatureComponent.tsx  # module-owned UI at root or component-specific dirs
|-- hooks/                # module-private hooks
|-- context/              # module-owned context
|-- modals/               # only when the module has multiple modals (single modal stays at root)
|-- utils/                # only for large module-private utils with descriptive names (never utils.ts)
`-- tests/                # feature-module tests
```

- Import another feature module **only** via its `index.ts` barrel — never deep-import another module's internals.
- Export public symbols at their declarations (except `index.ts` re-exports); never export speculative helpers or unused internals.
- Add a brief comment on every exported component naming consuming modules and why they use it, and keep it updated when consumers change:
  ```tsx
  /** Used by the chat and plugins modules to display the active provider. */
  export function ProviderBadge() {}
  ```
- Use specific names and concise comments wherever intent, ordering, invariants, or edge cases would be unclear.

## Placement by usage & ownership

| Kind | Single-file / single-module | Cross-file / cross-module | Constraints |
|---|---|---|---|
| **Types** | In the sole owning file | `src/shared/types.ts` (2+ files) | No module-local `types.ts`; no duplicates; brief doc comment per shared type |
| **Utilities** | In the sole owning file (or `modules/<feature>/utils/<descriptiveName>.ts` if too large) | `src/shared/utils.ts` (2+ files or cross-module) | Never name a module file `utils.ts`; brief doc comment per shared utility |
| **Constants** | In the sole owning file | `src/shared/constants.ts` (2+ files) | `UPPER_SNAKE_CASE` only for runtime-independent fixed values (runtime-derived values like platform detection follow utility rules); no module-local `constants.ts`; brief doc comment per shared constant |
| **Hooks** | `src/modules/<feature>/hooks/` (even if used by multiple components in the same module) | `src/shared/hooks/` (2+ feature modules) | Search for an existing equivalent hook first |
| **Contexts** | `src/modules/<feature>/context/` (e.g. `AuthContext`) | `src/shared/context/` (app-wide, e.g. `ThemeContext`) | Decided by ownership, not consumer count alone |
| **UI & Modals** | Inside owning module (`modals/` only if 2+ modals) | `src/shared/ui/` (2+ different feature modules) | Never `src/shared/view/ui/`; export only components with real consumers |
| **API access** | Call shared helpers; keep transport out of presentational UI | `src/shared/api.ts` | Centralize endpoints and shared request helpers; do not scatter paths |
| **Tests** | `src/modules/<feature>/tests/` | `src/shared/tests/` (shared code only) | Add/update focused tests for changed hooks, utils, API, state, and components |

Within `src/shared/types.ts`, `src/shared/utils.ts`, and `src/shared/constants.ts`:
- Keep related definitions adjacent, avoid catch-all groups, and document each item individually.
- Start each group with `//----------------- DESCRIPTION OF GROUP ------------` and separate unrelated groups with `// ---------------------------`.

## State discipline

Applies to React state, reducer state, context state, and external-store state:
- Add a brief comment right above every newly introduced state declaration explaining why it is essential and how it is used (don't merely restate its name).
- Do not introduce state that can be reliably derived from props or existing state.
- If a task temporarily requires questionable/redundant state, mark it with `// ! Possibly unnecessary - <brief reason>` (never add redundant state just to annotate it).

## Verify before finishing

1. Spot-check changed files against the rules above (`@/...` imports, barrel-only cross-module imports, `type` only, placement & grouping comments, state comments).
2. Run narrow relevant frontend tests, then `npm run test:client`, `npm run build:client`, `npm run typecheck`, and `npm run lint` when task scope and environment permit.
