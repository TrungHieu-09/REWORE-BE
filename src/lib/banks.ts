// Đổi tên ngân hàng người bán nhập tay thành mã VietQR (để tạo mã QR). Không nhận ra thì trả chuỗi rỗng và chỉ hiện số tài khoản.
const BANKS: { code: string; names: string[] }[] = [
  { code: "VCB", names: ["vietcombank", "vcb", "ngoai thuong"] },
  { code: "TCB", names: ["techcombank", "tcb", "ky thuong"] },
  { code: "MB", names: ["mbbank", "mb bank", "mb", "quan doi", "military"] },
  { code: "ACB", names: ["acb", "a chau"] },
  { code: "VPB", names: ["vpbank", "vpb", "viet nam thinh vuong"] },
  { code: "BIDV", names: ["bidv", "dau tu va phat trien"] },
  { code: "CTG", names: ["vietinbank", "viettinbank", "ctg", "cong thuong"] },
  { code: "TPB", names: ["tpbank", "tpb", "tien phong"] },
  { code: "STB", names: ["sacombank", "stb", "sai gon thuong tin"] },
  { code: "VBA", names: ["agribank", "vba", "nong nghiep"] },
  { code: "HDB", names: ["hdbank", "hdb"] },
  { code: "SHB", names: ["shb", "sai gon ha noi"] },
  { code: "VIB", names: ["vib", "quoc te"] },
  { code: "OCB", names: ["ocb", "phuong dong"] },
  { code: "MSB", names: ["msb", "maritime", "hang hai"] },
  { code: "SCB", names: ["scb"] },
  { code: "EIB", names: ["eximbank", "eib"] },
  { code: "SEAB", names: ["seabank", "seab", "dong nam a"] },
  { code: "LPB", names: ["lpbank", "lienvietpostbank", "lpb", "lien viet"] },
  { code: "NAB", names: ["namabank", "nab", "nam a"] },
  { code: "ABB", names: ["abbank", "abb", "an binh"] },
  { code: "BAB", names: ["bacabank", "bab", "bac a"] },
  { code: "VAB", names: ["vietabank", "vab", "viet a"] },
  { code: "PVCB", names: ["pvcombank", "pvcb"] },
  { code: "NCB", names: ["ncb", "quoc dan"] },
  { code: "KLB", names: ["kienlongbank", "klb", "kien long"] },
  { code: "VCCB", names: ["vietcapitalbank", "vccb", "ban viet"] },
  { code: "CAKE", names: ["cake"] },
  { code: "Ubank", names: ["ubank"] },
  { code: "TIMO", names: ["timo"] },
];

const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/\b(ngan hang|tmcp|thuong mai co phan)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const bankCodeFromName = (bankName: string | null | undefined) => {
  if (!bankName) return "";
  const text = normalize(bankName);
  if (!text) return "";
  const compact = text.replace(/\s/g, "");
  const exact = BANKS.find((bank) => bank.code.toLowerCase() === compact || bank.names.some((n) => n.replace(/\s/g, "") === compact));
  if (exact) return exact.code;
  const partial = BANKS.find((bank) => bank.names.some((n) => n.length > 3 && (text.includes(n) || compact.includes(n.replace(/\s/g, "")))));
  return partial?.code ?? "";
};

export const vietQrUrl = (bankCode: string, accountNumber: string, accountName: string, amount: number, memo: string) =>
  bankCode && accountNumber
    ? `https://img.vietqr.io/image/${encodeURIComponent(bankCode)}-${encodeURIComponent(accountNumber)}-compact2.png?${new URLSearchParams({
        amount: String(Math.round(amount)),
        addInfo: memo,
        accountName,
      })}`
    : "";
