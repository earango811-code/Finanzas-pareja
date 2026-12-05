import { describe, expect, it } from "vitest";
import { parseStatement } from "@/domain/statement";
import { xlsxToText } from "@/lib/xlsx";

// Arma un .xlsx mínimo (ZIP sin comprimir) con los archivos dados. Datos ficticios.
function zipStored(files: Record<string, string>): ArrayBuffer {
  const enc = new TextEncoder();
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const n = enc.encode(name);
    const d = enc.encode(content);
    const crc = crc32(d);
    const local = new Uint8Array(30 + n.length + d.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, d.length, true);
    lv.setUint32(22, d.length, true);
    lv.setUint16(26, n.length, true);
    local.set(n, 30);
    local.set(d, 30 + n.length);
    const central = new Uint8Array(46 + n.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, d.length, true);
    cv.setUint32(24, d.length, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, offset, true);
    central.set(n, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const part of [...locals, ...centrals, end]) {
    all.set(part, p);
    p += part.length;
  }
  return all.buffer;
}

describe("Excel (.xlsx) del banco", () => {
  it("movimientos de la cuenta de ahorros: fechas de Excel y valores con signo", async () => {
    // 46356 = 30/11/2026 (con hora: 46356.2083)
    const sheet = `<worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>
      <row r="2"><c r="A2"><v>46356.208333</v></c><c r="B2" t="s"><v>4</v></c><c r="D2"><v>-100000</v></c></row>
      <row r="3"><c r="A3"><v>46356</v></c><c r="B3" t="inlineStr"><is><t>ABONO INTERESES</t></is></c><c r="D3"><v>6.21</v></c></row>
    </sheetData></worksheet>`;
    const shared = `<sst><si><t>Fecha</t></si><si><t>Descripción</t></si><si><t>Referencia</t></si><si><t>Valor</t></si><si><r><t>TRANSFERENCIA </t></r><r><t>FICTICIA</t></r></si></sst>`;
    const text = await xlsxToText(zipStored({ "xl/worksheets/sheet1.xml": sheet, "xl/sharedStrings.xml": shared }));
    expect(parseStatement(text).lines).toEqual([
      { date: "2026-11-30", description: "TRANSFERENCIA FICTICIA", amount: 100000, direction: "debito" },
      { date: "2026-11-30", description: "ABONO INTERESES", amount: 6, direction: "credito" },
    ]);
  });

  it("extracto de la tarjeta: etiquetas con prefijo x: y se usa la hoja PESOS", async () => {
    const row = (r: number, cells: string[]) =>
      `<x:row r="${r}">${cells.map((v, i) => `<x:c r="${String.fromCharCode(65 + i)}${r}" t="str"><x:v>${v}</x:v></x:c>`).join("")}</x:row>`;
    const pesos = `<x:worksheet xmlns:x="m"><x:sheetData>
      ${row(1, ["Movimientos durante el periodo"])}
      ${row(2, ["Número de autorización", "Fecha", "Movimientos", "Valor Movimiento", "Número de cuotas", "Valor cuota/abono"])}
      ${row(3, ["111", "25/10/2026", "SUPERMERCADO FICTICIO", "328.200,00", "1/1", "0,00"])}
      ${row(4, ["222", "30/10/2026", "ABONO SUCURSAL VIRTUAL", "-4.231.857,00", "", "-4.231.857,00"])}
    </x:sheetData></x:worksheet>`;
    const dolares = `<x:worksheet xmlns:x="m"><x:sheetData>${row(1, ["Fecha", "Movimientos", "Valor Movimiento"])}${row(2, ["01/10/2026", "EN DOLARES", "9,99"])}</x:sheetData></x:worksheet>`;
    const wb = `<x:workbook xmlns:x="m"><x:sheets><x:sheet name="DOLARES" sheetId="1" r:id="R1" /><x:sheet name="PESOS" sheetId="2" r:id="R2" /></x:sheets></x:workbook>`;
    const rels = `<Relationships><Relationship Target="/xl/worksheets/sheet1.xml" Id="R1" /><Relationship Target="/xl/worksheets/sheet2.xml" Id="R2" /></Relationships>`;
    const text = await xlsxToText(
      zipStored({ "xl/workbook.xml": wb, "xl/_rels/workbook.xml.rels": rels, "xl/worksheets/sheet1.xml": dolares, "xl/worksheets/sheet2.xml": pesos }),
    );
    expect(parseStatement(text, { invertSigns: true }).lines).toEqual([
      { date: "2026-10-25", description: "SUPERMERCADO FICTICIO", amount: 328200, direction: "debito" },
      { date: "2026-10-30", description: "ABONO SUCURSAL VIRTUAL", amount: 4231857, direction: "credito" },
    ]);
  });
});
