import {
  childElements,
  decodeXmlText,
  escapeXmlText,
  parseXml,
  rootElement,
  serializeXml,
  textOf,
} from './xml';

function reserialise(text: string): string {
  return serializeXml(parseXml(text));
}

describe('parseXml', () => {
  it('reads elements, attributes and nesting', () => {
    const document = parseXml(
      `<?xml version="1.0"?>\n<gameList>\n  <game id="1" source='es-de'>\n    <name>Golden Sun</name>\n  </game>\n</gameList>\n`,
    );

    expect(document.malformed).toBe(false);
    expect(rootElement(document)?.name).toBe('gameList');
    const [game] = childElements(rootElement(document)!, 'game');
    expect(game?.attributes).toEqual([
      { name: 'id', value: '1' },
      { name: 'source', value: 'es-de' },
    ]);
    expect(childElements(game!, 'name').map(textOf)).toEqual(['Golden Sun']);
  });

  it('keeps the declaration, comments and CDATA as their own nodes', () => {
    const document = parseXml(
      `<?xml version="1.0" encoding="UTF-8"?><!-- by Skraper --><gameList><game><desc><![CDATA[a < b]]></desc></game></gameList>`,
    );

    expect(document.nodes[0]).toEqual({
      kind: 'raw',
      text: '<?xml version="1.0" encoding="UTF-8"?>',
    });
    expect(document.nodes[1]).toEqual({ kind: 'comment', text: ' by Skraper ' });
    expect(textOf(rootElement(document)!)).toBe('a < b');
  });

  it('strips a byte order mark rather than choke on it', () => {
    expect(rootElement(parseXml('﻿<gameList />'))?.name).toBe('gameList');
  });

  it('resolves the entities a scraped description is full of', () => {
    expect(decodeXmlText('Tom &amp; Jerry &lt;3 &quot;fun&quot; &#65;&#x42;')).toBe(
      'Tom & Jerry <3 "fun" AB',
    );
  });

  it('leaves an entity it does not know exactly as written', () => {
    // Round-tripping matters more than resolving: `&nbsp;` has no meaning in
    // XML, but turning it into `&amp;nbsp;` would corrupt the file.
    expect(decodeXmlText('a&nbsp;b')).toBe('a&nbsp;b');
    expect(escapeXmlText('a&nbsp;b')).toBe('a&nbsp;b');
    expect(escapeXmlText('Tom & Jerry')).toBe('Tom &amp; Jerry');
  });

  it('escapes `"` back to `&quot;` in text but leaves `\'` bare, like ES-DE', () => {
    // The reference library's snes gamelist writes `&quot;Mode 7&quot;`; the
    // reader decodes it, so the writer must re-encode it or the file drifts on
    // every save. ES-DE (pugixml) writes `"` as `&quot;` and `'` literally —
    // dozens of apostrophes in the real gamelists, not one `&apos;`.
    expect(escapeXmlText('some "Mode 7" effects')).toBe('some &quot;Mode 7&quot; effects');
    expect(escapeXmlText("Isaac's friends")).toBe("Isaac's friends");
  });
});

describe('parseXml recovery', () => {
  it('closes what the file left open, and says the file was broken', () => {
    const document = parseXml('<gameList><game><name>Chrono Trig');

    expect(document.malformed).toBe(true);
    expect(textOf(rootElement(document)!)).toBe('Chrono Trig');
  });

  it('closes intermediate elements when a closing tag skips one', () => {
    const document = parseXml('<gameList><game><name>Zelda</game></gameList>');

    expect(document.malformed).toBe(true);
    expect(childElements(rootElement(document)!, 'game')).toHaveLength(1);
  });

  it('ignores a closing tag that never opened', () => {
    const document = parseXml('<gameList></desc><game /></gameList>');

    expect(document.malformed).toBe(true);
    expect(childElements(rootElement(document)!, 'game')).toHaveLength(1);
  });

  it('survives a stray `<` in text', () => {
    const document = parseXml('<gameList><desc>2 < 3</desc></gameList>');

    expect(document.malformed).toBe(true);
    expect(textOf(rootElement(document)!)).toContain('2 < 3');
  });

  it('answers for a file that is not XML at all', () => {
    const document = parseXml('this is not xml');

    expect(rootElement(document)).toBeUndefined();
    expect(document.malformed).toBe(false); // nothing to recover — just text
  });
});

describe('serializeXml', () => {
  it('round-trips a document unchanged', () => {
    const source = `<?xml version="1.0"?>\n<gameList>\n  <game>\n    <path>./a.gba</path>\n    <name>A</name>\n  </game>\n</gameList>\n`;

    expect(reserialise(source)).toBe(source);
  });

  it('re-escapes what it decoded, and only that', () => {
    const source = `<?xml version="1.0"?>\n<gameList>\n  <desc>Tom &amp; Jerry &lt;3 &quot;fun&quot;</desc>\n</gameList>\n`;

    expect(reserialise(source)).toBe(source);
  });

  it('never reflows text content', () => {
    const source = `<gameList>\n  <desc>Line one.\n\n  Line two.</desc>\n</gameList>\n`;

    expect(reserialise(source)).toContain('<desc>Line one.\n\n  Line two.</desc>');
  });

  it('writes an element with nothing in it as self-closing', () => {
    expect(reserialise('<gameList></gameList>')).toBe('<gameList />\n');
  });

  it('keeps attributes, comments and CDATA', () => {
    const source = `<gameList version="2">\n  <!-- keep me -->\n  <game>\n    <desc><![CDATA[a < b]]></desc>\n  </game>\n</gameList>\n`;

    expect(reserialise(source)).toBe(source);
  });
});
