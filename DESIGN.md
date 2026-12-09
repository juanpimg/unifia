# Design system: Unifia

The vocabulary for the hub UI, in the spirit of [Impeccable](https://github.com/pbakaus/impeccable):
named rules instead of taste debates. Our north star is **"Quiet terminal"**:
graphite surfaces, one voice, and the conversation as the page.

## Rules

**The Chat Is the Page.** Only the conversation gets full width and full text.
Harness activity (reasoning, tools, shells) collapses into one-line runs you can
open; system context never renders as a message.

**Mono Means Machine.** Session ids, paths, counts, timestamps, tool names and
model ids are monospace. Prose, titles and buttons are sans. If it looks like
data, it is mono; if it reads like a sentence, it is not.

**One Accent, Earned.** The light accent marks the primary action and the live
dot. Status hues (ok / warn / danger) carry state and nothing else - never
decoration.

**Flat Until Touched.** Surfaces are flat; depth exists only on things you
operate: popovers, sheets, the send button. No decorative shadows, no gradients.

**The Harness Is a Guest.** We show what the model said to the chat, not the
machinery around it. Harness quirks are normalized at the edge, never leaked
into the conversation.

**AA or Gone.** Body and metadata text clear WCAG AA (4.5:1) on both `--bg` and
`--surface`. Muted is not an excuse.

**Dark First, Light on Request.** Graphite is the identity; the light palette is
a full token override for daylight, never a per-component patch. Both themes
must pass the same accessibility audit.

**44 for Thumbs.** Primary controls keep a 44px touch target; secondary ones a
24px minimum.

**One Row, Then Scroll.** Docks never wrap to a second line; they scroll
horizontally instead.

## Tokens

- Surfaces step `--bg` → `--panel` → `--surface` → `--surface-2` → `--surface-3`;
  elevation is a lighter surface, not a shadow.
- Radii: `--radius-sm` (chips), `--radius` (cards, popovers), `--radius-lg`
  (sheets), `999px` for pills.
- Type: 15px body (1.62 line-height), 12.5px metadata, 11px labels, monospace
  for machine data.
- Motion: 120-260ms ease; everything collapses under
  `prefers-reduced-motion: reduce`.

## Do

- Do reach for a token before a literal hex value.
- Do let a running session be the loudest thing in the list.
- Do prefer a disclosure over a wall of text.

## Don't

- Don't add a second accent color.
- Don't render harness context (tool catalogs, reminders) as chat.
- Don't put prose in monospace or machine data in prose.
- Don't let a badge wrap the dock onto two rows.
