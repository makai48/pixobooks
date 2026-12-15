import { describe, expect, it } from "vitest";
import {
  isMerchantMomoChannel,
  mobileMoneyLabel,
  mobileMoneyOrder,
  mobileMoneySelectOptions,
  sortMobileMoneyChannels,
} from "./paymentChannels";
import type { PaymentChannel } from "@/types";

const channel = (code: string, name: string, extra: Partial<PaymentChannel> = {}): PaymentChannel => ({
  id: `id-${code}`,
  code,
  name,
  kind: "mobile_money",
  openingBalance: 0,
  active: true,
  ...extra,
});

describe("mobile money provider naming and order", () => {
  it("orders MTN MOMO, MTN Mobile Money, then Airtel Money", () => {
    const sorted = sortMobileMoneyChannels([
      channel("airtel_money", "Airtel Money"),
      channel("mtn_momo", "MTN Mobile Money"),
      channel("mobile_money", "Mobile Money"),
    ]);
    expect(sorted.map((c) => c.code)).toEqual([
      "mobile_money",
      "mtn_momo",
      "airtel_money",
    ]);
    expect(mobileMoneyOrder("mobile_money")).toBeLessThan(
      mobileMoneyOrder("mtn_momo"),
    );
    expect(mobileMoneyOrder("mtn_momo")).toBeLessThan(
      mobileMoneyOrder("airtel_money"),
    );
  });

  it("labels by canonical name regardless of the stored name", () => {
    expect(mobileMoneyLabel({ code: "mobile_money", name: "Mobile Money" })).toBe("MTN MOMO");
    expect(mobileMoneyLabel({ code: "mtn_momo", name: "MTN Mobile Money" })).toBe("MTN Mobile Money");
    expect(mobileMoneyLabel({ code: "airtel_money", name: "Airtel Money" })).toBe("Airtel Money");
    expect(mobileMoneyLabel({ code: "other", name: "Custom" })).toBe("Custom");
  });

  it("treats only the generic pool code as the merchant channel", () => {
    expect(isMerchantMomoChannel("mobile_money")).toBe(true);
    expect(isMerchantMomoChannel("mtn_momo")).toBe(false);
    expect(isMerchantMomoChannel("airtel_money")).toBe(false);
  });

  it("builds dropdown options with MTN MOMO first and unattributed by default", () => {
    const options = mobileMoneySelectOptions([
      channel("airtel_money", "Airtel Money"),
      channel("mtn_momo", "MTN Mobile Money"),
      channel("mobile_money", "Mobile Money"),
      channel("cash", "Cash / Till", { kind: "cash" }),
      channel("mtn_momo", "Inactive MTN", { id: "inactive", active: false }),
    ]);
    expect(options).toEqual([
      { value: "", label: "MTN MOMO" },
      { value: "id-mtn_momo", label: "MTN Mobile Money" },
      { value: "id-airtel_money", label: "Airtel Money" },
    ]);
  });
});
