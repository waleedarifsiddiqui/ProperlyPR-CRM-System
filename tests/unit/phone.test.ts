import { describe, expect, it } from "vitest";
import { normalizePhone } from "@/lib/phone";

describe("normalizePhone", () => {
  it.each([
    ["5551234567", "5551234567"],
    ["(555) 123-4567", "5551234567"],
    ["555.123.4567", "5551234567"],
    ["555 123 4567", "5551234567"],
    ["+1 (555) 123-4567", "5551234567"],
    ["1-555-123-4567", "5551234567"],
    ["15551234567", "5551234567"],
    ["  555-123-4567  ", "5551234567"],
  ])("normalises %j to %j", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each([
    [""],
    ["   "],
    ["n/a"],
    ["555-1234"], // 7 digits
    ["555123456"], // 9 digits
    ["25551234567"], // 11 digits not starting with 1
    ["+44 20 7946 0958"], // UK number, 12 digits
    ["555-123-4567 ext 89"], // extension makes it 12 digits
    ["115551234567"], // 12 digits: only one leading 1 is dropped
  ])("returns null for %j", (input) => {
    expect(normalizePhone(input)).toBeNull();
  });

  it("returns null for null and undefined", () => {
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });

  it("keeps a 10-digit number that happens to start with 1", () => {
    expect(normalizePhone("1234567890")).toBe("1234567890");
  });
});
