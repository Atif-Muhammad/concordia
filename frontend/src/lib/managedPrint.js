export const preparePrintHtml = (html = "") => {
  if (!html) return "";

  return String(html)
    .replace(/<script\b[^>]*>[\s\S]*?window\.print\([\s\S]*?<\/script>/gi, "")
    .replace(/window\.onload\s*=\s*[^<;]+;?/gi, "")
    .replace(/window\.print\s*\(\s*\)\s*;?/gi, "");
};

const writePreparingDocument = (printWindow, title) => {
  printWindow.document.open();
  printWindow.document.write(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>${title}</title>
        <style>
          body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: Arial, sans-serif; color: #334155; background: #f8fafc; }
          .box { border: 1px solid #e2e8f0; background: white; padding: 24px 28px; border-radius: 12px; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08); text-align: center; }
          .title { font-size: 16px; font-weight: 700; margin-bottom: 6px; }
          .muted { font-size: 12px; color: #64748b; }
        </style>
      </head>
      <body>
        <div class="box">
          <div class="title">Preparing print view...</div>
          <div class="muted">Please wait while the challan is rendered.</div>
        </div>
      </body>
    </html>
  `);
  printWindow.document.close();
};

const waitForPrintAssets = async (printWindow, timeoutMs = 2500) => {
  const doc = printWindow.document;
  const imagePromises = Array.from(doc.images || []).map((img) => {
    if (img.complete) return Promise.resolve();
    return new Promise((resolve) => {
      img.onload = resolve;
      img.onerror = resolve;
    });
  });

  const fontPromise = doc.fonts?.ready?.catch?.(() => undefined) || Promise.resolve();
  const assetPromise = Promise.allSettled([...imagePromises, fontPromise]);
  const timeoutPromise = new Promise((resolve) => setTimeout(resolve, timeoutMs));

  await Promise.race([assetPromise, timeoutPromise]);
};

/**
 * Fixed white space on paper for printed reports (and "Save as PDF").
 * Pages were being cut at the left / top when the print dialog used "Margins: None" or the printer's
 * unprintable border ate into content placed at the page edge. This adds, on EVERY printed page:
 *  - a page margin (@page, applied last so it wins over the report's own rule), and
 *  - an inner gap that does not depend on the dialog's margin setting: repeating top/bottom spacer rows
 *    (thead / tfoot of a wrapper table repeat on each page) and left/right padding.
 * Wide tables are kept inside the page width (cells wrap instead of running off the side).
 */
export const REPORT_PAGE_MARGIN_MM = 8;
export const REPORT_INNER_GAP_MM = 5;

const SAFE_PRINT_CSS = `
  @page { margin: ${REPORT_PAGE_MARGIN_MM}mm; }
  html, body { margin: 0 !important; padding: 0 !important; width: auto !important; min-width: 0 !important; }
  table.cerp-safe-print { width: 100%; border-collapse: collapse; border: 0; margin: 0; }
  table.cerp-safe-print > thead > tr > td,
  table.cerp-safe-print > tfoot > tr > td { height: ${REPORT_INNER_GAP_MM}mm; padding: 0; border: 0; background: transparent; }
  table.cerp-safe-print > tbody > tr > td.cerp-safe-print-body { padding: 0 ${REPORT_INNER_GAP_MM}mm; border: 0; vertical-align: top; }
  table.cerp-safe-print > thead { display: table-header-group; }
  table.cerp-safe-print > tfoot { display: table-footer-group; }
  .cerp-safe-print-body table { max-width: 100%; }
  .cerp-safe-print-body th, .cerp-safe-print-body td { overflow-wrap: anywhere; }
  .cerp-safe-print-body img, .cerp-safe-print-body svg { max-width: 100%; }
  @media print { .cerp-safe-print-body tr { break-inside: avoid; page-break-inside: avoid; } }
`;

export const applySafePrintLayout = (html = "") => {
  const src = String(html || "");
  if (!src || src.includes("cerp-safe-print")) return src;
  const style = `<style data-safe-print>${SAFE_PRINT_CSS}</style>`;
  let out = /<\/head>/i.test(src) ? src.replace(/<\/head>/i, `${style}</head>`) : `${style}${src}`;
  const open = out.match(/<body[^>]*>/i);
  const closeIdx = out.search(/<\/body>/i);
  const wrapStart = '<table class="cerp-safe-print" role="presentation"><thead><tr><td></td></tr></thead><tfoot><tr><td></td></tr></tfoot><tbody><tr><td class="cerp-safe-print-body">';
  const wrapEnd = "</td></tr></tbody></table>";
  if (open && closeIdx > -1) {
    const bodyStart = open.index + open[0].length;
    return `${out.slice(0, bodyStart)}${wrapStart}${out.slice(bodyStart, closeIdx)}${wrapEnd}${out.slice(closeIdx)}`;
  }
  return `${wrapStart}${out}${wrapEnd}`;
};

export const openManagedPrintWindow = async ({ html, title = "Print Challan", toast, printWindow = null, report = false }) => {
  const targetWindow = printWindow || window.open("", "_blank");

  if (!targetWindow) {
    toast?.({
      title: "Pop-up blocked",
      description: "Please allow pop-ups to print challans.",
      variant: "destructive",
    });
    return false;
  }

  writePreparingDocument(targetWindow, title);
  // Reports get a fixed margin on every printed page; challans keep their own exact layout
  const preparedHtml = report ? applySafePrintLayout(preparePrintHtml(html)) : preparePrintHtml(html);

  await new Promise((resolve) => setTimeout(resolve, 50));

  targetWindow.document.open();
  targetWindow.document.write(preparedHtml);
  targetWindow.document.close();

  await new Promise((resolve) => setTimeout(resolve, 100));
  await waitForPrintAssets(targetWindow);

  try {
    targetWindow.focus?.();
    targetWindow.print?.();
  } catch (error) {
    console.error("Print failed:", error);
    toast?.({ title: "Print error", description: "Failed to open browser print dialog.", variant: "destructive" });
    return false;
  }

  return true;
};

export const buildBulkPrintHtml = (htmlParts = []) => `
  <!DOCTYPE html>
  <html>
    <head>
      <style>
        @media print {
          .page-break { page-break-after: always; }
          @page { margin: 0; }
          body { margin: 0; }
        }
      </style>
    </head>
    <body>
      ${htmlParts.map((html, index) => `<div class="${index < htmlParts.length - 1 ? "page-break" : ""}">${html}</div>`).join("")}
    </body>
  </html>
`;

export const renderAndPrintChallans = async ({ renderers = [], title = "Print Challans", toast }) => {
  const printWindow = window.open("", "_blank");

  if (!printWindow) {
    toast?.({
      title: "Pop-up blocked",
      description: "Please allow pop-ups to print challans.",
      variant: "destructive",
    });
    return false;
  }

  writePreparingDocument(printWindow, title);

  const htmlParts = [];
  for (const render of renderers) {
    htmlParts.push(await render());
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return openManagedPrintWindow({
    html: buildBulkPrintHtml(htmlParts),
    title,
    toast,
    printWindow,
  });
};
