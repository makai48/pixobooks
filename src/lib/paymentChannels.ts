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
/** Canonical provider label for a channel of any kind. */
export function paymentChannelLabel(channel: {
  kind?: string | null;
  code?: string | null;
  name?: string | null;
}): string {
  return channel.kind === "mobile_money"
    ? mobileMoneyLabel(channel)
    : channel.name || "Channel";
}

/** Cash → Bank → mobile providers (canonical order) → everything else. */
export function sortPaymentChannels<
  T extends { kind: string; code: string; name?: string | null },
>(channels: T[]): T[] {
  const kindRank = (kind: string) =>
    kind === "cash" ? 0 : kind === "bank" ? 1 : kind === "mobile_money" ? 2 : 3;
  return channels
    .slice()
    .sort(
      (a, b) =>
        kindRank(a.kind) - kindRank(b.kind) ||
        (a.kind === "mobile_money" && b.kind === "mobile_money"
          ? mobileMoneyOrder(a.code) - mobileMoneyOrder(b.code)
          : 0) ||
        String(a.name || "").localeCompare(String(b.name || "")),
    );
}

export type ChannelTransferValidation =
  | { ok: true; received: number }
  | { ok: false; error: string };

/**
 * Client-side mirror of the server rules in transfer_channel_funds.
 * The fee is deducted from the amount credited to the destination, so
 * the destination always receives amount - fee (> 0 by construction).
 * `fromBalance` is only consulted when known (cleared users); the server
 * locks the channel and judges the real balance regardless.
 */
export function validateChannelTransfer(input: {
  fromId?: string | null;
  toId?: string | null;
  amount: number;
  fee?: number;
  fromBalance?: number | null;
}): ChannelTransferValidation {
  const amount = Number(input.amount) || 0;
  const fee = Number(input.fee) || 0;
  if (!input.fromId || !input.toId) {
    return { ok: false, error: "Choose both the source and destination channel." };
  }
  if (input.fromId === input.toId) {
    return { ok: false, error: "Source and destination channels must differ." };
  }
  if (!(amount > 0)) {
    return { ok: false, error: "Transfer amount must be greater than zero." };
  }
  if (fee < 0) {
    return { ok: false, error: "Transaction charges cannot be negative." };
  }
  if (fee >= amount) {
    return { ok: false, error: "Transaction charges must be less than the transfer amount." };
  }
  if (
    input.fromBalance != null &&
    input.fromBalance + 0.005 < amount
  ) {
    return {
      ok: false,
      error: `Insufficient funds: ${amount.toFixed(2)} requested exceeds the available balance.`,
    };
  }
  return { ok: true, received: amount - fee };
}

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
