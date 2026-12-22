/**
 * `text` as a search compares it: lower-case, any run of white space (no-break spaces too) as one
 * space, and without the word joiners that keep a phrase on one line.
 */
export const searchText = (text: string) =>
  text.replace(/\u2060/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
