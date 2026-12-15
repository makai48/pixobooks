import type { PaymentChannel } from "@/types";

/**
 * Canonical mobile-money providers, in display order. Channel codes are
 * stable database identifiers; only the labels changed (2026-12-15):
 * the legacy generic pool (`mobile_money`) is the MTN MOMO merchant
 * channel, `mtn_momo` is MTN Mobile Money and `airtel_money` is Airtel
 * Money. MTN MOMO is identified by Merchant Code + Registered Names;
 * the other two by mobile number + Registered Names.
 */
export const MOBILE_MONEY_PROVIDERS = [
  { code: "mobile_money", label: "MTN MOMO", merchant: true },
  { code: "mtn_momo", label: "MTN Mobile Money", merchant: false },
  { code: "airtel_money", label: "Airtel Money", merchant: false },
] as const;

export function isMerchantMomoChannel(code?: string | null): boolean {
  return code === "mobile_money";
}

export function mobileMoneyLabel(channel: {
  code?: string | null;
  name?: string | null;
}): string {
  const hit = MOBILE_MONEY_PROVIDERS.find((p) => p.code === channel.code);
  return hit ? hit.label : channel.name || "Mobile Money";
}

export function mobileMoneyOrder(code?: string | null): number {
  const idx = MOBILE_MONEY_PROVIDERS.findIndex((p) => p.code === code);
  return idx === -1 ? 99 : idx;
}

export function sortMobileMoneyChannels<
  T extends { code: string; name?: string | null },
>(channels: T[]): T[] {
  return channels
    .slice()
    .sort(
      (a, b) =>
        mobileMoneyOrder(a.code) - mobileMoneyOrder(b.code) ||
        String(a.name || "").localeCompare(String(b.name || "")),
    );
}

/**
 * Provider dropdown options in canonical order. The merchant channel is
 * the empty value: an unattributed tender pools into it by derivation,
 * exactly like the legacy generic MoMo pool it replaces.
 */
export function mobileMoneySelectOptions(
  channels: Pick<PaymentChannel, "id" | "code" | "name" | "kind" | "active">[],
): { value: string; label: string }[] {
  const active = channels.filter((c) => c.kind === "mobile_money" && c.active);
  const byCode = new Map(active.map((c) => [c.code, c] as const));
  const options: { value: string; label: string }[] = [
    { value: "", label: "MTN MOMO" },
  ];
  for (const provider of MOBILE_MONEY_PROVIDERS.slice(1)) {
    const channel = byCode.get(provider.code);
    if (channel) options.push({ value: channel.id, label: provider.label });
  }
  for (const channel of sortMobileMoneyChannels(active)) {
    if (MOBILE_MONEY_PROVIDERS.some((p) => p.code === channel.code)) continue;
    options.push({ value: channel.id, label: mobileMoneyLabel(channel) });
  }
  return options;
}
