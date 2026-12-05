// Lector mínimo de Excel (.xlsx) para los extractos del banco, sin librerías externas.
// Un .xlsx es un ZIP con XML adentro: se descomprime con DecompressionStream (navegador y
// Node 18+) y se convierte la hoja a texto tabulado, que luego lee parseStatement.

interface ZipEntry {
  name: string;
  method: number; // 0 = sin comprimir, 8 = deflate
  compressedSize: number;
  localOffset: number;
}

function readZipEntries(buf: Uint8Array): ZipEntry[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // Fin del directorio central: firma 0x06054b50, buscada desde el final
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("El archivo no es un Excel (.xlsx) válido");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipFile(buf: Uint8Array, e: ZipEntry): Promise<string> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const nameLen = dv.getUint16(e.localOffset + 26, true);
  const extraLen = dv.getUint16(e.localOffset + 28, true);
  const start = e.localOffset + 30 + nameLen + extraLen;
  const data = buf.slice(start, start + e.compressedSize);
  if (e.method === 0) return withoutPrefixes(new TextDecoder().decode(data));
  if (e.method !== 8) throw new Error("Compresión del Excel no soportada");
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return withoutPrefixes(await new Response(stream).text());
}

/** Algunos programas escriben las etiquetas con prefijo (<x:row>, <x:c>): se quitan. */
function withoutPrefixes(xml: string): string {
  return xml.replace(/<(\/?)[A-Za-z][\w.-]*:(?=[A-Za-z])/g, "<$1");
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

/** Texto de un <si> o <is>: puede venir partido en varios <t> (texto con formato). */
function textOf(xml: string): string {
  return decodeXml([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
}

/** "AB12" → índice de columna 27. */
function colIndex(ref: string): number {
  const letters = ref.replace(/\d+$/, "");
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Número de serie de Excel (días desde 1899-12-30) → "dd/mm/aaaa". */
function excelDate(serial: number): string {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 864e5);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
}

/**
 * Convierte un .xlsx en texto tabulado (una fila por línea). Usa la hoja `preferSheet` si
 * existe (ej. "PESOS" en el extracto de la tarjeta) o la primera. Las fechas, que Excel
 * guarda como número, salen como dd/mm/aaaa en las columnas cuyo encabezado dice "Fecha".
 */
export async function xlsxToText(input: ArrayBuffer, preferSheet = "PESOS"): Promise<string> {
  const buf = new Uint8Array(input);
  const entries = readZipEntries(buf);
  const byName = new Map(entries.map((e) => [e.name, e]));

  const shared: string[] = [];
  const ss = byName.get("xl/sharedStrings.xml");
  if (ss) for (const m of (await readZipFile(buf, ss)).matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]));

  // Hojas en el orden del libro, con su nombre
  let sheetPath = entries.find((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))?.name;
  const wb = byName.get("xl/workbook.xml");
  const rels = byName.get("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const wbXml = await readZipFile(buf, wb);
    const relXml = await readZipFile(buf, rels);
    const sheets = [...wbXml.matchAll(/<sheet\b[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map((m) => ({ name: decodeXml(m[1]), rid: m[2] }));
    const target = (rid: string) => {
      const t = relXml.match(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]*)"`))?.[1]
        ?? relXml.match(new RegExp(`<Relationship\\b[^>]*Target="([^"]*)"[^>]*Id="${rid}"`))?.[1];
      return t ? (t.startsWith("/") ? t.slice(1) : `xl/${t}`) : undefined;
    };
    const chosen = sheets.find((s) => s.name.toUpperCase() === preferSheet.toUpperCase()) ?? sheets[0];
    if (chosen) sheetPath = target(chosen.rid) ?? sheetPath;
  }
  const sheet = sheetPath ? byName.get(sheetPath) : undefined;
  if (!sheet) throw new Error("No encontré hojas en el Excel");
  const xml = await readZipFile(buf, sheet);

  const rows: string[][] = [];
  const numeric: boolean[][] = [];
  for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    const isNum: boolean[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const body = c[2] ?? "";
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/\bt="([^"]*)"/)?.[1];
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value = "";
      let num = false;
      if (type === "s" && v !== undefined) value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") value = textOf(body);
      else if (type === "str" || type === "e") value = decodeXml(v ?? "");
      else if (type === "b") value = v === "1" ? "VERDADERO" : "FALSO";
      else if (v !== undefined) {
        value = v;
        num = true;
      }
      const idx = ref ? colIndex(ref) : cells.length;
      cells[idx] = value.replace(/[\t\r\n]+/g, " ");
      isNum[idx] = num;
    }
    rows.push(Array.from(cells, (x) => x ?? ""));
    numeric.push(Array.from(isNum, (x) => !!x));
  }

  // Columnas de fecha: las del encabezado "Fecha"; ahí los números son días de Excel
  let dateCols = new Set<number>();
  rows.forEach((row, i) => {
    const cols = row.map((v, j) => (/^fecha/i.test(v.trim()) ? j : -1)).filter((j) => j >= 0);
    if (cols.length) dateCols = new Set(cols);
    else
      for (const j of dateCols) {
        const n = Number(row[j]);
        if (numeric[i][j] && n > 20_000 && n < 80_000) row[j] = excelDate(n);
      }
  });
  return rows.map((r) => r.join("\t")).join("\n");
}
