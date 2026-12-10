/** @jest-environment node */
// AUD-1-10: set-path password policy (10-128 chars, mixed classes, common-password denylist).
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  isCommonPassword,
  isPasswordInputTooLong,
  passwordPolicyError,
} from "@/lib/passwordPolicy"

describe("passwordPolicyError", () => {
  it("uses a 10 character minimum", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(10)
    expect(passwordPolicyError("Aa1!aaaaa")).not.toBeNull() // 9
    expect(passwordPolicyError("Xk7!mQ2#pL")).toBeNull() // 10
  })

  it("uses a 128 character maximum", () => {
    expect(PASSWORD_MAX_LENGTH).toBe(128)
    const base = "Xk7!mQ2#"
    expect(passwordPolicyError(base + "a".repeat(128 - base.length))).toBeNull()
    expect(passwordPolicyError(base + "a".repeat(129 - base.length))).not.toBeNull()
  })

  it("requires upper, lower, digit and symbol", () => {
    expect(passwordPolicyError("xk7!mq2#plzz")).not.toBeNull()
    expect(passwordPolicyError("XK7!MQ2#PLZZ")).not.toBeNull()
    expect(passwordPolicyError("Xkj!mQw#pLzz")).not.toBeNull()
    expect(passwordPolicyError("Xk7mQ2pLzzab")).not.toBeNull()
  })

  it.each(["Password123!", "P@ssw0rd2026", "!Qwerty12345", "Welcome123#", "Letmein!2026"])(
    "rejects the common password %s",
    (pw) => {
      expect(isCommonPassword(pw)).toBe(true)
      expect(passwordPolicyError(pw)).not.toBeNull()
    },
  )

  it("accepts an uncommon password", () => {
    expect(isCommonPassword("Xk7!mQ2#pL")).toBe(false)
  })
})

describe("isPasswordInputTooLong", () => {
  it("only rejects oversized login input", () => {
    expect(isPasswordInputTooLong("a".repeat(1024))).toBe(false)
    expect(isPasswordInputTooLong("a".repeat(1025))).toBe(true)
  })
})
