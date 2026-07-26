/**
 * A small, tolerant XML reader and writer.
 *
 * `gamelist.xml` is written by ES-DE, by rival scrapers, and by hand, so the
 * reader's job is to survive whatever it is handed: unclosed tags, stray
 * closing tags, a missing declaration, a truncated file. Nothing here throws —
 * a file that cannot be understood comes back as far as it got, flagged
 * `malformed`, and the caller degrades one system instead of the app (§6).
 *
 * The writer's job is the mirror image: re-emit everything it was given,
 * including elements, attributes and comments this app knows nothing about.
 * That is what makes task 4.4 possible — ROM Manager must never be the reason a
 * field another tool wrote disappears.
 *
 * A general-purpose XML library would do both, but every one of them is either
 * Node-only or an order of magnitude more code than the format needs; this
 * file stays in `src/shared` and is bundleable into the renderer.
 */

export interface XmlAttribute {
  readonly name: string;
  readonly value: string;
}

export interface XmlElement {
  readonly kind: 'element';
  readonly name: string;
  readonly attributes: readonly XmlAttribute[];
  readonly children: readonly XmlNode[];
}

export interface XmlText {
  readonly kind: 'text';
  /** Entity references already resolved. */
  readonly text: string;
  /**
   * The exact source between the surrounding tags, before entity decoding —
   * present only for text the parser read, absent for a value the writer set.
   * Emitting it verbatim keeps an unedited field byte for byte: the reference
   * library mixes literal `"` and `&quot;` inside a single description, so no
   * stateless escape policy can reproduce both — only the original bytes can.
   */
  readonly raw?: string;
}

export interface XmlComment {
  readonly kind: 'comment';
  /** The text between `<!--` and `-->`, verbatim. */
  readonly text: string;
}

export interface XmlCData {
  readonly kind: 'cdata';
  readonly text: string;
}

/**
 * An XML declaration, a doctype, or a processing instruction. Re-emitted
 * character for character rather than understood.
 */
export interface XmlRaw {
  readonly kind: 'raw';
  readonly text: string;
}

export type XmlNode = XmlElement | XmlText | XmlComment | XmlCData | XmlRaw;

export interface XmlDocument {
  /** Top-level nodes in order: declaration, comments, the root element, … */
  readonly nodes: readonly XmlNode[];
  /** True when the parser had to recover — the file is not well-formed. */
  readonly malformed: boolean;
}

/**
 * The first top-level element.
 *
 * Deliberately not a field on the document: a caller usually wants the element
 * with a particular *name*, because ES-DE writes `<alternativeEmulator>` ahead
 * of `<gameList>` and "the first element" is then the wrong answer (§6).
 */
export function rootElement(document: XmlDocument): XmlElement | undefined {
  return document.nodes.find((node): node is XmlElement => node.kind === 'element');
}

const NAME_START = /[A-Za-z_:]/;
const WHITESPACE = /\s/;

export function parseXml(text: string): XmlDocument {
  // A UTF-8 BOM is normal on Windows and is not part of the document.
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const top: XmlNode[] = [];
  const open: MutableElement[] = [];
  let malformed = false;
  let position = 0;

  const children = (): XmlNode[] => open[open.length - 1]?.children ?? top;

  while (position < source.length) {
    const next = source.indexOf('<', position);
    if (next === -1) {
      pushText(children(), source.slice(position));
      break;
    }
    if (next > position) {
      pushText(children(), source.slice(position, next));
    }

    if (source.startsWith('<!--', next)) {
      const end = source.indexOf('-->', next + 4);
      children().push({
        kind: 'comment',
        text: source.slice(next + 4, end === -1 ? undefined : end),
      });
      malformed = malformed || end === -1;
      position = end === -1 ? source.length : end + 3;
      continue;
    }

    if (source.startsWith('<![CDATA[', next)) {
      const end = source.indexOf(']]>', next + 9);
      children().push({
        kind: 'cdata',
        text: source.slice(next + 9, end === -1 ? undefined : end),
      });
      malformed = malformed || end === -1;
      position = end === -1 ? source.length : end + 3;
      continue;
    }

    const processing = source.startsWith('<?', next);
    if (processing || source.startsWith('<!', next)) {
      const close = processing ? source.indexOf('?>', next + 2) : endOfDeclaration(source, next);
      const end = close === -1 ? -1 : close + (processing ? 2 : 1);
      children().push({ kind: 'raw', text: source.slice(next, end === -1 ? undefined : end) });
      malformed = malformed || end === -1;
      position = end === -1 ? source.length : end;
      continue;
    }

    if (source.startsWith('</', next)) {
      const end = source.indexOf('>', next);
      const name = source.slice(next + 2, end === -1 ? source.length : end).trim();
      // A closing tag that matches something further down the stack closes
      // everything above it too; one that matches nothing is simply dropped.
      const depth = lastIndexOfName(open, name);
      if (depth === -1) {
        malformed = true;
      } else {
        malformed = malformed || depth !== open.length - 1;
        open.length = depth;
      }
      position = end === -1 ? source.length : end + 1;
      malformed = malformed || end === -1;
      continue;
    }

    if (!NAME_START.test(source[next + 1] ?? '')) {
      // A bare `<` in text. Invalid XML, but keeping it is friendlier than
      // dropping the rest of the file. No `raw`, so a write escapes it to
      // `&lt;` — repairing the file rather than re-emitting invalid markup.
      children().push({ kind: 'text', text: '<' });
      malformed = true;
      position = next + 1;
      continue;
    }

    const tag = parseTag(source, next);
    if (tag === undefined) {
      pushText(children(), source.slice(next));
      malformed = true;
      break;
    }
    const element: MutableElement = {
      kind: 'element',
      name: tag.name,
      attributes: tag.attributes,
      children: [],
    };
    children().push(element);
    if (!tag.selfClosing) {
      open.push(element);
    }
    malformed = malformed || tag.malformed;
    position = tag.end;
  }

  // Anything still open at the end of the file is closed where it stands.
  malformed = malformed || open.length > 0;

  return { nodes: top, malformed };
}

export interface SerializeXmlOptions {
  /** One level of indentation. */
  readonly indent?: string;
  readonly newline?: string;
}

export function serializeXml(document: XmlDocument, options: SerializeXmlOptions = {}): string {
  const indent = options.indent ?? '  ';
  const newline = options.newline ?? '\n';

  const lines: string[] = [];
  for (const node of document.nodes) {
    // Whitespace between top-level nodes is layout, and layout is ours.
    if (node.kind === 'text' && node.text.trim() === '') {
      continue;
    }
    lines.push(serializeNode(node, { indent, newline, depth: 0 }));
  }
  return lines.length === 0 ? '' : `${lines.join(newline)}${newline}`;
}

/** Builds an element, dropping attributes when there are none to write. */
export function xmlElement(
  name: string,
  children: readonly XmlNode[] = [],
  attributes: readonly XmlAttribute[] = [],
): XmlElement {
  return { kind: 'element', name, attributes, children };
}

export function xmlText(text: string): XmlText {
  return { kind: 'text', text };
}

/** The same element with different children — the only edit the writer needs. */
export function withChildren(element: XmlElement, children: readonly XmlNode[]): XmlElement {
  return { ...element, children };
}

export function childElements(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter(
    (child): child is XmlElement =>
      child.kind === 'element' && (name === undefined || child.name === name),
  );
}

/** The first child element with this name — the reader's workhorse. */
export function firstChildElement(element: XmlElement, name: string): XmlElement | undefined {
  return element.children.find(
    (child): child is XmlElement => child.kind === 'element' && child.name === name,
  );
}

/** An element's text content: every text and CDATA descendant, concatenated. */
export function textOf(element: XmlElement): string {
  let text = '';
  for (const child of element.children) {
    if (child.kind === 'text' || child.kind === 'cdata') {
      text += child.text;
    } else if (child.kind === 'element') {
      text += textOf(child);
    }
  }
  return text;
}

/**
 * Resolves the five predefined entities and numeric character references.
 *
 * Anything else — `&nbsp;`, a DTD-defined entity — is left exactly as written,
 * and the escaper below leaves it alone in turn, so an entity this app does not
 * know still survives a read/write round trip.
 */
export function decodeXmlText(value: string): string {
  if (!value.includes('&')) {
    return value;
  }
  return value.replace(
    /&(#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9._-]*);/g,
    (match, reference: string) => {
      if (reference.startsWith('#')) {
        const code = reference.startsWith('#x')
          ? Number.parseInt(reference.slice(2), 16)
          : Number.parseInt(reference.slice(1), 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[reference] ?? match;
    },
  );
}

export function escapeXmlText(value: string): string {
  // `"` is escaped in text content to match what the reader decoded (`&quot;`)
  // and what ES-DE/pugixml itself writes, so a read/write round trip is exact.
  // `'` is deliberately left literal — ES-DE writes it bare, and the reference
  // library holds dozens of apostrophes and not one `&apos;`.
  return value
    .replace(UNESCAPED_AMPERSAND, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(UNESCAPED_AMPERSAND, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** An `&` that does not already begin an entity reference. */
const UNESCAPED_AMPERSAND = /&(?!(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9._-]*);)/g;

interface MutableElement {
  kind: 'element';
  name: string;
  attributes: XmlAttribute[];
  children: XmlNode[];
}

interface ParsedTag {
  readonly name: string;
  readonly attributes: XmlAttribute[];
  readonly selfClosing: boolean;
  /** Index just past the `>`. */
  readonly end: number;
  readonly malformed: boolean;
}

/** Reads `<name attr="value" …>` or `<name … />` starting at `start`. */
function parseTag(source: string, start: number): ParsedTag | undefined {
  let position = start + 1;
  while (
    position < source.length &&
    !WHITESPACE.test(source[position] ?? '') &&
    !'/>'.includes(source[position] ?? '')
  ) {
    position++;
  }
  const name = source.slice(start + 1, position);
  const attributes: XmlAttribute[] = [];
  let malformed = false;

  for (;;) {
    while (position < source.length && WHITESPACE.test(source[position] ?? '')) {
      position++;
    }
    if (position >= source.length) {
      return undefined; // truncated mid-tag
    }
    if (source.startsWith('/>', position)) {
      return { name, attributes, selfClosing: true, end: position + 2, malformed };
    }
    if (source[position] === '>') {
      return { name, attributes, selfClosing: false, end: position + 1, malformed };
    }
    if (source[position] === '/') {
      // A stray slash mid-tag; skip it rather than give up on the element.
      malformed = true;
      position++;
      continue;
    }

    const nameStart = position;
    while (
      position < source.length &&
      !WHITESPACE.test(source[position] ?? '') &&
      !'=/>'.includes(source[position] ?? '')
    ) {
      position++;
    }
    const attributeName = source.slice(nameStart, position);
    while (position < source.length && WHITESPACE.test(source[position] ?? '')) {
      position++;
    }
    if (source[position] !== '=') {
      // A valueless attribute is HTML, not XML — kept as empty rather than lost.
      attributes.push({ name: attributeName, value: '' });
      malformed = true;
      continue;
    }

    position++;
    while (position < source.length && WHITESPACE.test(source[position] ?? '')) {
      position++;
    }
    const quote = source[position];
    if (quote === '"' || quote === "'") {
      const end = source.indexOf(quote, position + 1);
      attributes.push({
        name: attributeName,
        value: decodeXmlText(source.slice(position + 1, end === -1 ? source.length : end)),
      });
      if (end === -1) {
        return undefined; // unterminated value: the rest of the file is text
      }
      position = end + 1;
      continue;
    }

    const valueStart = position;
    while (
      position < source.length &&
      !WHITESPACE.test(source[position] ?? '') &&
      !'/>'.includes(source[position] ?? '')
    ) {
      position++;
    }
    attributes.push({
      name: attributeName,
      value: decodeXmlText(source.slice(valueStart, position)),
    });
    malformed = true;
  }
}

interface SerializeContext {
  readonly indent: string;
  readonly newline: string;
  readonly depth: number;
  /**
   * Inside mixed or text-only content, where whitespace is the author's and
   * not the serialiser's to reflow. Zero indentation follows from it.
   */
  readonly inline?: boolean;
}

/** Everything nested in text content is written as it stands, on one line. */
const INLINE: SerializeContext = { indent: '', newline: '', depth: 0, inline: true };

function serializeNode(node: XmlNode, context: SerializeContext): string {
  const padding = context.indent.repeat(context.depth);
  switch (node.kind) {
    case 'element':
      return padding + serializeElement(node, context);
    case 'comment':
      return `${padding}<!--${node.text}-->`;
    case 'cdata':
      return `${padding}<![CDATA[${node.text}]]>`;
    case 'raw':
      return padding + node.text;
    case 'text':
      // Text read from a file carries its exact source: emit it verbatim so an
      // unedited field keeps its bytes. Only a value the writer synthesised
      // (no `raw`) is escaped from the decoded string.
      if (context.inline === true) {
        return padding + (node.raw ?? escapeXmlText(node.text));
      }
      return padding + escapeXmlText(node.text.trim());
  }
}

function serializeElement(element: XmlElement, context: SerializeContext): string {
  const attributes = element.attributes
    .map((attribute) => ` ${attribute.name}="${escapeXmlAttribute(attribute.value)}"`)
    .join('');
  const open = `<${element.name}${attributes}`;

  const meaningful = element.children.filter(
    (child) => child.kind !== 'text' || child.text.trim() !== '',
  );
  if (meaningful.length === 0) {
    return `${open} />`;
  }

  const hasElements = meaningful.some((child) => child.kind === 'element');
  const hasText = meaningful.some((child) => child.kind === 'text' || child.kind === 'cdata');
  if (!hasElements || hasText) {
    // Mixed or pure text content is never reflowed: the whitespace inside a
    // `<desc>` is the author's, not ours.
    const inline = element.children.map((child) => serializeNode(child, INLINE)).join('');
    return `${open}>${inline}</${element.name}>`;
  }

  const body = meaningful
    .map((child) => serializeNode(child, { ...context, depth: context.depth + 1 }))
    .join(context.newline);
  const padding = context.indent.repeat(context.depth);
  return `${open}>${context.newline}${body}${context.newline}${padding}</${element.name}>`;
}

function pushText(children: XmlNode[], text: string): void {
  if (text !== '') {
    // `raw` is the undecoded source, so a write can re-emit it exactly (task 4.4).
    children.push({ kind: 'text', text: decodeXmlText(text), raw: text });
  }
}

function lastIndexOfName(open: readonly MutableElement[], name: string): number {
  for (let depth = open.length - 1; depth >= 0; depth--) {
    if (open[depth]?.name === name) {
      return depth;
    }
  }
  return -1;
}

/** `<!DOCTYPE … [ … ]>` — the internal subset may hold `>` characters. */
function endOfDeclaration(source: string, start: number): number {
  const close = source.indexOf('>', start);
  const bracket = source.indexOf('[', start);
  if (bracket === -1 || close === -1 || bracket > close) {
    return close;
  }
  const subsetEnd = source.indexOf(']', bracket);
  return subsetEnd === -1 ? -1 : source.indexOf('>', subsetEnd);
}
