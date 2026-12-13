import { openManagedPrintWindow } from "@/lib/managedPrint";

/**
 * Converts a numeric amount to formal words format (e.g. 15000 -> Fifteen Thousand Rupees Only)
 */
export const numberToWords = (num) => {
  const n = Math.round(Number(num) || 0);
  if (n === 0) return "Zero Rupees Only";

  const ones = [
    "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
    "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
    "Seventeen", "Eighteen", "Nineteen"
  ];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

  const convertChunk = (val) => {
    let str = "";
    if (val >= 100) {
      str += ones[Math.floor(val / 100)] + " Hundred ";
      val %= 100;
    }
    if (val >= 20) {
      str += tens[Math.floor(val / 10)] + " ";
      val %= 10;
    }
    if (val > 0) {
      str += ones[val] + " ";
    }
    return str.trim();
  };

  let result = "";
  let rem = n;

  if (rem >= 1000000000) {
    result += convertChunk(Math.floor(rem / 1000000000)) + " Billion ";
    rem %= 1000000000;
  }
  if (rem >= 1000000) {
    result += convertChunk(Math.floor(rem / 1000000)) + " Million ";
    rem %= 1000000;
  }
  if (rem >= 1000) {
    result += convertChunk(Math.floor(rem / 1000)) + " Thousand ";
    rem %= 1000;
  }
  if (rem > 0) {
    result += convertChunk(rem) + " ";
  }

  return (result.trim() + " Rupees Only").replace(/\s+/g, " ");
};

/**
 * Helper to fetch and convert college logo to base64 Data URL for standalone popup printing
 */
export const getCollegeLogoDataUrl = async () => {
  if (typeof window === "undefined") return "/logo.png";
  try {
    const res = await fetch("/logo.png");
    if (res.ok) {
      const blob = await res.blob();
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = () => resolve(`${window.location.origin}/logo.png`);
        reader.readAsDataURL(blob);
      });
    }
  } catch {
    // fallback
  }
  return `${window.location.origin}/logo.png`;
};

/**
 * Expense receipt: an office copy and a payee copy on one A4 page, in the finance print style (black on white).
 */
export const generateExpenseReceiptHtml = ({
  expense,
  issuerName = "",
  logoUrl = "/logo.png",
  printDate = new Date(),
}) => {
  if (!expense) return "";

  const voucherNo =
    expense.receiptNo ||
    expense.voucherNo ||
    (String(expense.id || expense._id || "").slice(-8).toUpperCase()) ||
    "001";

  const rawDate = expense.date ? new Date(expense.date) : new Date();
  const expenseDate = !isNaN(rawDate.getTime())
    ? rawDate.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })
    : String(expense.date || "");

  const rawCreatedAt = expense.createdAt ? new Date(expense.createdAt) : new Date();
  const issueDateTime = !isNaN(rawCreatedAt.getTime())
    ? rawCreatedAt.toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      })
    : new Date().toLocaleString("en-GB");

  const issuer =
    issuerName ||
    expense.createdByName ||
    expense.createdBy?.name ||
    expense.approvedByName ||
    expense.issuer ||
    "Accounts Staff";

  const category =
    expense.category ||
    (expense.expenseType ? "Inventory" : "General Expense");

  const subCategory =
    expense.subCategory ||
    expense.expenseType ||
    expense.inventoryItem?.itemName ||
    expense.itemName ||
    "—";

  // Build descriptive text including item name if present in inventory
  let description = expense.description || expense.expenseTitle || expense.title || "Official Expense";
  if (expense.inventoryItem?.itemName && !description.includes(expense.inventoryItem.itemName)) {
    description = `[Item: ${expense.inventoryItem.itemName}] ${description}`;
  } else if (expense.itemName && !description.includes(expense.itemName)) {
    description = `[Item: ${expense.itemName}] ${description}`;
  }

  const rawAmount = Number(expense.amount || 0);
  const formattedAmount = rawAmount.toLocaleString("en-PK");
  const amountWords = numberToWords(rawAmount);

  const paymentAccount = expense.walletName || expense.paymentMethod || "College Treasury Account";
  const vendor = expense.vendor || "";

  const printTimestamp = printDate.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });

  const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const copy = (label) => `
  <section class="receipt">
    <div class="header">
      <div class="brand">
        <img src="${logoUrl}" alt="" class="logo" />
        <div>
          <div class="college">Concordia College Peshawar</div>
          <div class="meta">60-C University Road, University Town, Peshawar</div>
          <div class="meta">Tel: 091-5619915</div>
        </div>
      </div>
      <div class="doc-title">Expense Receipt</div>
      <div class="copy-label">${label}</div>
    </div>

    <table class="info">
      <tr>
        <th>Voucher No.</th><td>VCH-${esc(voucherNo)}</td>
        <th>Expense Date</th><td>${esc(expenseDate)}</td>
      </tr>
      <tr>
        <th>Paid From</th><td>${esc(paymentAccount)}</td>
        <th>Issued On</th><td>${esc(issueDateTime)}</td>
      </tr>
      <tr>
        <th>Issued By</th><td>${esc(issuer)}</td>
        <th>Vendor / Payee</th><td>${esc(vendor || "—")}</td>
      </tr>
    </table>

    <table class="items">
      <thead>
        <tr>
          <th style="width: 7%;">#</th>
          <th style="width: 20%;">Category</th>
          <th style="width: 20%;">Sub Category</th>
          <th>Description</th>
          <th style="width: 18%;" class="num">Amount (Rs.)</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td class="center">1</td>
          <td>${esc(category)}</td>
          <td>${esc(subCategory)}</td>
          <td>${esc(description)}</td>
          <td class="num">${formattedAmount}</td>
        </tr>
        <tr class="total">
          <td colspan="4" class="num">Total</td>
          <td class="num">${formattedAmount}</td>
        </tr>
      </tbody>
    </table>

    <div class="words"><strong>Amount in words:</strong> ${esc(amountWords)}</div>

    <div class="signatures">
      <div><span>Prepared By</span><small>${esc(issuer)}</small></div>
      <div><span>Accounts Officer</span><small>Verified</small></div>
      <div><span>Principal / Director</span><small>Authorized</small></div>
    </div>

    <div class="footer">
      <span>Computer-generated receipt</span>
      <span>Printed: ${esc(printTimestamp)}</span>
    </div>
  </section>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Expense Receipt - VCH-${esc(voucherNo)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@1,700&display=swap" rel="stylesheet">
  <style>
    @page { size: A4 portrait; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #000; background: #fff; font-size: 10px; line-height: 1.35; }
    .receipt { width: 100%; padding: 2mm 0; page-break-inside: avoid; break-inside: avoid; }
    /* branding left, receipt name centred on the page, copy label right */
    .header { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; border-bottom: 2px solid #000; padding-bottom: 5px; margin-bottom: 8px; }
    .brand { display: flex; align-items: center; gap: 10px; }
    .logo { height: 44px; width: 44px; object-fit: contain; }
    .college { font-size: 12px; font-weight: 800; letter-spacing: 0.3px; text-transform: uppercase; white-space: nowrap; }
    .doc-title { font-family: 'Playfair Display', Georgia, serif; font-style: italic; font-size: 18px; font-weight: 700; text-align: center; white-space: nowrap; }
    .meta { font-size: 8.5px; font-weight: 600; }
    .copy-label { text-align: right; font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { border: 1px solid #000; padding: 4px 6px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
    th { background: #f1f5f9; font-weight: 800; }
    table.info { margin-bottom: 8px; }
    table.info th { width: 16%; font-size: 9px; }
    table.items th { text-transform: uppercase; font-size: 8.5px; }
    .num { text-align: right; }
    .center { text-align: center; }
    tr.total td { font-weight: 800; background: #f8fafc; }
    .words { margin: 8px 0 0; font-size: 10px; }
    .signatures { display: flex; justify-content: space-between; gap: 24px; margin-top: 34px; }
    .signatures div { flex: 1; border-top: 1.5px solid #000; padding-top: 3px; text-align: center; }
    .signatures span { display: block; font-weight: 700; font-size: 9.5px; }
    .signatures small { font-size: 8.5px; }
    .footer { display: flex; justify-content: space-between; margin-top: 10px; font-size: 8.5px; }
    .cut { border-top: 1px dashed #000; margin: 7mm 0; position: relative; }
    .cut span { position: absolute; top: -7px; left: 50%; transform: translateX(-50%); background: #fff; padding: 0 8px; font-size: 8px; }
  </style>
</head>
<body>
  ${copy("Office Copy")}
  <div class="cut"><span>cut here</span></div>
  ${copy("Payee Copy")}
</body>
</html>`;
};

/**
 * Universal print handler for Expense receipts
 */
export const printExpenseReceipt = async ({
  expense,
  currentUser = null,
  toast = null,
  printWindow = null,
}) => {
  if (!expense) return false;

  try {
    const logoUrl = await getCollegeLogoDataUrl();
    const issuerName =
      expense.createdByName ||
      expense.createdBy?.name ||
      expense.approvedByName ||
      expense.issuer ||
      currentUser?.name ||
      "Staff";

    const html = generateExpenseReceiptHtml({
      expense,
      issuerName,
      logoUrl,
      printDate: new Date(),
    });

    const voucherNo =
      expense.receiptNo ||
      expense.voucherNo ||
      (String(expense.id || expense._id || "").slice(-8).toUpperCase()) ||
      "Receipt";

    return await openManagedPrintWindow({
      report: true, // same fixed page margins as every finance print
      html,
      title: `Expense_Receipt_${voucherNo}`,
      toast,
      printWindow,
    });
  } catch (error) {
    console.error("Failed to print expense receipt:", error);
    toast?.({
      title: "Print Failed",
      description: "Unable to generate expense receipt print view.",
      variant: "destructive",
    });
    return false;
  }
};
