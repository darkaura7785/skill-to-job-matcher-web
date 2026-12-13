/* =============================================================================
 * doc_parser.js — Self-contained text extraction for uploaded documents.
 *
 * The browser build accepts PDF, DOCX, CSV and TXT uploads.  Everything is
 * decoded in the page with built-in platform APIs only — no third-party
 * library is downloaded or evaluated, so the folder stays safe to host as
 * plain static files.
 *
 *   DOCX  → ZIP container; read the central directory, inflate
 *           word/document.xml with DecompressionStream('deflate-raw'),
 *           then pull the text out of the XML.
 *   PDF   → parse the object table, decompress FlateDecode streams and
 *           pull text out of the content streams (BT/ET ... Tj/TJ).
 *   CSV   → folded into rows of plain text.
 *   TXT   → decoded as UTF-8.
 * ========================================================================== */

const DocParser = (() => {
  'use strict';

  /* ── Helpers ──────────────────────────────────────────────────────────── */

  function decodeUtf8(bytes) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  function decodeUtf16be(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(view.getUint16(i, false));
    }
    return out;
  }

  /** Strips XML tags and resolves the handful of entities Word emits. */
  function xmlToText(xml) {
    return xml
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  /* ── ZIP (DOCX) ───────────────────────────────────────────────────────── */

  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LFH_SIG = 0x04034b50;

  /** Finds the end-of-central-directory record and returns its offset. */
  function findEocd(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const maxBack = Math.min(bytes.length, 0xffff + 22);
    for (let i = 22; i <= maxBack; i += 1) {
      const offset = bytes.length - i;
      if (offset < 0) {
        break;
      }
      if (view.getUint32(offset, true) === EOCD_SIG) {
        return offset;
      }
    }
    return -1;
  }

  /**
   * Reads the ZIP central directory and returns
   * [{name, method, compressedSize, uncompressedSize, localOffset}].
   */
  function readZipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = findEocd(bytes);
    if (eocd < 0) {
      throw new Error('Not a valid ZIP/DOCX container.');
    }

    const count = view.getUint16(eocd + 10, true);
    let pointer = view.getUint32(eocd + 16, true);
    const entries = [];

    for (let i = 0; i < count; i += 1) {
      if (view.getUint32(pointer, true) !== CD_SIG) {
        break;
      }
      const method = view.getUint16(pointer + 10, true);
      const compressedSize = view.getUint32(pointer + 20, true);
      const uncompressedSize = view.getUint32(pointer + 24, true);
      const nameLength = view.getUint16(pointer + 28, true);
      const extraLength = view.getUint16(pointer + 30, true);
      const commentLength = view.getUint16(pointer + 32, true);
      const localOffset = view.getUint32(pointer + 42, true);
      const name = decodeUtf8(bytes.subarray(pointer + 46, pointer + 46 + nameLength));

      entries.push({
        name,
        method,
        compressedSize,
        uncompressedSize,
        localOffset,
      });

      pointer += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  }

  /** Returns the raw (still compressed) bytes of one ZIP entry. */
  function readZipPayload(bytes, entry) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const local = entry.localOffset;
    if (view.getUint32(local, true) !== LFH_SIG) {
      throw new Error(`Corrupt DOCX entry: ${entry.name}`);
    }
    const nameLength = view.getUint16(local + 26, true);
    const extraLength = view.getUint16(local + 28, true);
    const dataStart = local + 30 + nameLength + extraLength;
    return bytes.subarray(dataStart, dataStart + entry.compressedSize);
  }

  /** Inflates a raw deflate stream using the platform's DecompressionStream. */
  async function inflateRaw(payload) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This browser cannot decompress DOCX files (no DecompressionStream).');
    }
    const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  }

  /** Extracts the plain text of a .docx file. */
  async function parseDocx(buffer) {
    const bytes = new Uint8Array(buffer);
    const entries = readZipEntries(bytes);
    const document = entries.find((e) => e.name === 'word/document.xml');
    if (!document) {
      throw new Error('DOCX file has no word/document.xml part.');
    }

    const payload = readZipPayload(bytes, document);
    let xml;
    if (document.method === 0) {
      xml = decodeUtf8(payload);
    } else {
      xml = decodeUtf8(await inflateRaw(payload));
    }

    // Paragraphs end with </w:p>; turn them into newlines so the section
    // and line-based heuristics in the resume parser can see the layout.
    return xmlToText(xml)
      .split('\n')
      .map((line) => line.trim())
      .filter((line, index, all) => line.length > 0 || index < all.length - 1)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
  }

  /* ── PDF ──────────────────────────────────────────────────────────────── */

  /**
   * Expands the small set of PDF string escapes (\n, \r, \t, \(, \),
   * \\, \ooo octal) that appear in text strings.
   */
  function decodePdfString(raw) {
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      i += 1;
      const next = raw[i];
      switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '(': out += '('; break;
        case ')': out += ')'; break;
        case '\\': out += '\\'; break;
        case '\n': break; // line continuation
        default:
          if (next >= '0' && next <= '7') {
            let oct = next;
            while (oct.length < 3 && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
              i += 1;
              oct += raw[i];
            }
            out += String.fromCharCode(parseInt(oct, 8));
          } else {
            out += next || '';
          }
      }
    }
    return out;
  }

  /**
   * Pulls the text-showing operators out of a decoded PDF content stream.
   * Handles literal strings (...) and hex strings <...>, plus the TJ array
   * form used for kerned text.
   */
  function textFromContentStream(content) {
    const lines = [];
    let current = '';

    const pushText = (value) => {
      current += value;
    };

    let i = 0;
    while (i < content.length) {
      const ch = content[i];

      if (ch === '(') {
        // Literal string — track nesting and escapes.
        let depth = 1;
        let raw = '';
        i += 1;
        while (i < content.length && depth > 0) {
          if (content[i] === '\\') {
            raw += content[i] + (content[i + 1] || '');
            i += 2;
            continue;
          }
          if (content[i] === '(') {
            depth += 1;
          } else if (content[i] === ')') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          raw += content[i];
          i += 1;
        }
        pushText(decodePdfString(raw));
        continue;
      }

      if (ch === '<' && content[i + 1] !== '<') {
        // Hex string.
        const end = content.indexOf('>', i);
        if (end < 0) {
          break;
        }
        const hex = content.slice(i + 1, end).replace(/[^0-9A-Fa-f]/g, '');
        let decoded = '';
        for (let k = 0; k + 1 < hex.length; k += 2) {
          decoded += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
        }
        pushText(decoded);
        i = end + 1;
        continue;
      }

      if (ch === 'T' || ch === 'd' || ch === 'T' || ch === '*') {
        // Text-positioning and line-breaking operators end a visual line.
        if (ch === 'T' && content[i + 1] === 'd') {
          lines.push(current);
          current = '';
          i += 2;
          continue;
        }
        if (ch === 'T' && content[i + 1] === 'J') {
          i += 2;
          continue;
        }
        if (ch === 'T' && content[i + 1] === '*') {
          lines.push(current);
          current = '';
          i += 2;
          continue;
        }
      }

      if (ch === 'E' && content[i + 1] === 'T') {
        lines.push(current);
        current = '';
        i += 2;
        continue;
      }

      i += 1;
    }

    if (current) {
      lines.push(current);
    }

    return lines
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }

  /** Locates every "stream ... endstream" block in a PDF buffer. */
  function findStreams(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = [];
    let i = 0;

    while (i < bytes.length - 6) {
      if (
        view.getUint32(i, false) === 0x73747265 && // "stre"
        bytes[i + 4] === 0x61 && // "a"
        bytes[i + 5] === 0x6d // "m"
      ) {
        let start = i + 6;
        if (bytes[start] === 0x0d) start += 1;
        if (bytes[start] === 0x0a) start += 1;
        const end = findBytes(bytes, 'endstream', start);
        if (end < 0) {
          break;
        }
        let stop = end;
        if (bytes[stop - 1] === 0x0a) stop -= 1;
        if (bytes[stop - 1] === 0x0d) stop -= 1;
        out.push(bytes.subarray(start, stop));
        i = end + 9;
        continue;
      }
      i += 1;
    }
    return out;
  }

  /** Index of a byte sequence in a buffer, or -1. */
  function findBytes(bytes, needle, from) {
    const target = [];
    for (let i = 0; i < needle.length; i += 1) {
      target.push(needle.charCodeAt(i));
    }
    outer: for (let i = from; i <= bytes.length - target.length; i += 1) {
      for (let k = 0; k < target.length; k += 1) {
        if (bytes[i + k] !== target[k]) {
          continue outer;
        }
      }
      return i;
    }
    return -1;
  }

  /** Inflates a zlib-wrapped PDF stream. */
  async function inflateZlib(payload) {
    if (typeof DecompressionStream === 'undefined') {
      return null;
    }
    try {
      const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream('deflate'));
      const buffer = await new Response(stream).arrayBuffer();
      return new Uint8Array(buffer);
    } catch (err) {
      return null;
    }
  }

  /** Extracts the plain text of a .pdf file. */
  async function parsePdf(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunks = [];

    for (const stream of findStreams(bytes)) {
      let content = null;

      // Try as a zlib stream first, then as raw deflate, then as plain bytes.
      const inflated = await inflateZlib(stream);
      if (inflated) {
        content = decodePdfBytes(inflated);
      } else {
        content = decodePdfBytes(stream);
      }

      if (!content) {
        continue;
      }
      // Only content streams carry page text.
      if (!/\bBT\b/.test(content)) {
        continue;
      }
      const text = textFromContentStream(content);
      if (text) {
        chunks.push(text);
      }
    }

    const text = chunks.join('\n\n').trim();
    if (!text) {
      throw new Error(
        'No readable text found in this PDF. It is probably a scanned image — paste the text instead.',
      );
    }
    return text;
  }

  /** Decodes a PDF stream, trying UTF-16BE when the BOM says so. */
  function decodePdfBytes(bytes) {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return decodeUtf16be(bytes.subarray(2));
    }
    return decodeUtf8(bytes);
  }

  /* ── CSV ──────────────────────────────────────────────────────────────── */

  /** Folds a CSV into readable plain text, one cell per line. */
  function parseCsv(text) {
    return text
      .split(/\r?\n/)
      .map((row) =>
        row
          .split(',')
          .map((cell) => cell.replace(/^"|"$/g, '').trim())
          .filter(Boolean)
          .join(' | '),
      )
      .filter(Boolean)
      .join('\n');
  }

  /* ── Public API ───────────────────────────────────────────────────────── */

  /**
   * Extracts plain text from a File.
   * Returns {text, kind, error}.  `error` is set when extraction failed.
   */
  async function extractText(file) {
    const name = (file && file.name) || '';
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();

    try {
      if (ext === 'docx') {
        const buffer = await file.arrayBuffer();
        return { text: await parseDocx(buffer), kind: 'docx', error: null };
      }

      if (ext === 'pdf') {
        const buffer = await file.arrayBuffer();
        return { text: await parsePdf(buffer), kind: 'pdf', error: null };
      }

      if (ext === 'csv') {
        const buffer = await file.arrayBuffer();
        return { text: parseCsv(decodeUtf8(new Uint8Array(buffer))), kind: 'csv', error: null };
      }

      // Plain text (and anything else we can read as UTF-8).
      const buffer = await file.arrayBuffer();
      return { text: decodeUtf8(new Uint8Array(buffer)), kind: 'txt', error: null };
    } catch (err) {
      return { text: '', kind: ext || 'txt', error: err && err.message ? err.message : String(err) };
    }
  }

  return { extractText, parseDocx, parsePdf, parseCsv };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = DocParser;
}
