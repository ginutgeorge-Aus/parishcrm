/** @jest-environment node */
// AUD-1-10: password policy — 10 to 128 characters, character mix, small common-password denylist.
import {
  PASSWORD_COMMON_MSG,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MSG,
  isCommonPassword,
  isPasswordInputTooLong,
  PASSWORD_INPUT_MAX_LENGTH,
  passwordPolicyError,
} from "@/lib/passwordPolicy"

describe("passwordPolicyError", () => {
  it("uses a 10 to 128 character window", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(10)
    expect(PASSWORD_MAX_LENGTH).toBe(128)
  })

  it.each([
    ["9 characters", "Tr0ub4d!x"],
    ["no uppercase", "tr0ub4dor&horse"],
    ["no lowercase", "TR0UB4DOR&HORSE"],
    ["no digit", "Troubador&horse"],
    ["no symbol", "Tr0ub4dorhorse"],
    ["129 characters", `Aa1!${"x".repeat(125)}`],
  ])("rejects %s with the length/mix message", (_label, pw) => {
    expect(passwordPolicyError(pw)).toBe(PASSWORD_MSG)
  })

  it.each([
    ["exactly 10 characters", "Tr0ub4d!xy"],
    ["exactly 128 characters", `Aa1!${"x".repeat(124)}`],
    ["a passphrase", "Correct-horse-battery-9"],
  ])("accepts %s", (_label, pw) => {
    expect(passwordPolicyError(pw)).toBeNull()
  })

  it.each(["Password123!", "P@ssw0rd2026", "!Qwerty12345", "Welcome2026!", "Admin@123456", "Letmein!2026", "Pa$$word1234", "Church2026!!"])(
    "rejects the common password %s",
    (pw) => {
      expect(passwordPolicyError(pw)).toBe(PASSWORD_COMMON_MSG)
    },
  )

  it("does not flag a password that only contains a common word", () => {
    expect(isCommonPassword("Summer-rain-falls-7")).toBe(false)
    expect(isCommonPassword("MyPassword-is-long-9")).toBe(false)
  })
})

describe("isPasswordInputTooLong", () => {
  it("caps login/re-verify input above the policy maximum so legacy long passwords still sign in", () => {
    expect(PASSWORD_INPUT_MAX_LENGTH).toBeGreaterThan(PASSWORD_MAX_LENGTH)
    expect(isPasswordInputTooLong("x".repeat(200))).toBe(false)
    expect(isPasswordInputTooLong("x".repeat(PASSWORD_INPUT_MAX_LENGTH))).toBe(false)
    expect(isPasswordInputTooLong("x".repeat(PASSWORD_INPUT_MAX_LENGTH + 1))).toBe(true)
    // Short legacy passwords are still accepted as input: the minimum applies only when setting one.
    expect(isPasswordInputTooLong("short")).toBe(false)
  })
})
