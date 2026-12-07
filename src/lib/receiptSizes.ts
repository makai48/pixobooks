/**
 * Receipt paper sizes - kept apart from receiptPdf so the UI can render the
 * options without importing jsPDF (which loads only when a PDF is requested).
 */
export function quickSizes(): { id: string; label: string; w: number; h: number }[] {
  return [
    { id: "58", label: "58 mm", w: 58, h: 200 },
    { id: "80", label: "80 mm", w: 80, h: 200 },
    { id: "99", label: "99 × 210 mm", w: 99, h: 210 },
  ];
}

export function corporateSizes(): { id: string; label: string; w: number; h: number }[] {
  return [
    { id: "A4", label: "A4 (210 × 297)", w: 210, h: 297 },
    { id: "A5", label: "A5 (148 × 210)", w: 148, h: 210 },
    { id: "Letter", label: "Letter (216 × 279)", w: 216, h: 279 },
  ];
}
