import { AbstractInputSuggest, App, TFile } from "obsidian";

/**
 * Autocompletes vault note paths (markdown files) into a text input,
 * with the note name highlighted and its folder shown beneath.
 * Free-typed paths still work — suggestions only assist, never gate.
 */
export class NotePathSuggest extends AbstractInputSuggest<TFile> {
	private cb: (path: string) => void;
	private input: HTMLInputElement;

	constructor(app: App, inputEl: HTMLInputElement, cb: (path: string) => void) {
		super(app, inputEl);
		this.cb = cb;
		this.input = inputEl;
	}

	getSuggestions(query: string): TFile[] {
		const q = query.trim().toLowerCase();
		const files = this.app.vault.getMarkdownFiles().sort((a, b) =>
			a.path.localeCompare(b.path)
		);
		if (!q) {
			return files.slice(0, 30);
		}
		const matches = files.filter((f) =>
			f.path.toLowerCase().includes(q)
		);
		// Fall back to basename matching if the full path doesn't hit
		const filtered = matches.length
			? matches
			: files.filter((f) => f.basename.toLowerCase().includes(q));
		return filtered.slice(0, 30);
	}

	renderSuggestion(file: TFile, el: HTMLElement): void {
		el.createEl("div", { text: file.basename, cls: "suggestion-title" });
		el.createEl("div", {
			text: file.parent ? file.parent.path + "/" : "",
			cls: "suggestion-note",
		});
	}

	selectSuggestion(file: TFile): void {
		this.input.value = file.path;
		this.input.dispatchEvent(new Event("input")); // trigger persistence
		this.cb(file.path);
		this.close();
	}
}
