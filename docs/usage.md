# Using the overlay

## Picking an element

The `◉ probe UI` button sits in the bottom right corner. Click it or press <kbd>Alt</kbd>+<kbd>U</kbd> to start picking. Every element you hover gets a blue outline. Touch screens have no hover, so tap the element instead.

Clicking or tapping an element opens a popup with its CSS selector, a text box and, when the page runs under the dev server, the component and source file. If you picked the wrong level, the ↑ and ↓ arrows at the top of the popup move the selection to the parent or the first child, and the outline follows.

## Sending a prompt

Type what you want and press <kbd>Cmd</kbd>+<kbd>Enter</kbd> (<kbd>Ctrl</kbd>+<kbd>Enter</kbd> outside macOS). The popup shows `sending…`, then closes, and the history panel opens on your prompt, which Claude already has. To take it back, click *cancel* on its entry. The button stays as long as the prompt is running. Claude drops the request if it hasn't changed anything yet; once a change is committed, *revert* is the way back. <kbd>Esc</kbd> or the close button gets you out of the popup at any time.

The *Recent prompts* menu keeps your last 10 prompts in localStorage. Picking one puts it back in the text box.

If the host passes `loadCapture`, the popup also has an *Attach a screenshot* checkbox. With it ticked, the next send captures a compressed JPEG of the element and attaches it. html2canvas only loads the first time it's needed, and the checkbox remembers its state.

## Following what Claude does

The ≡ history panel lists your prompts and updates each time Claude pushes a status: `in_progress`, `editing` with the file name, `done` or `error`.

When Claude asks a question, it shows up there with a reply box. While the panel is closed, the history button carries a badge with the number of questions waiting, and clicking it opens the history on the first one.

A `done` entry that came with a commit has a revert button. It sends Claude a new prompt asking to undo that commit.

## Code and todo modes

The `◇ code` / `☑ todo · N` button opens the mode panel, and the popup has the same switch.

In code mode, the default, each prompt goes to Claude as soon as you send it.

In todo mode, *add to list* (or <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd>) saves the element and your note to a list, and the probe stays on so you can pick the next element. The list is kept in localStorage and survives a reload. *send list* sends one prompt per item, in order.

With *Send the whole list as one block* ticked, the items go out together as a single event that carries them as structured `items` (see [reference.md](reference.md#to-do-lists-sent-as-one-block)), 50 per block. Whatever doesn't fit stays in the list for the next send. Items leave the list once they're sent, so retrying after an error never sends one twice.

After *send list* the history panel opens. Each prompt of the send has its own entry there, with its own *cancel* button.

Screenshots work in todo mode too, on hosts that pass `loadCapture`. With *Attach a screenshot* ticked, the capture is taken when you add the item, since the element may be gone by the time you send, and it shows as a thumbnail in the list. Captures are only kept in memory: after a reload the list is still there, but without them. One request carries about 2 MB of captures. In a block, the items over that budget go without theirs, and the panel names them.
