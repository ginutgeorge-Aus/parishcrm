"use client"

import { useEffect, useRef, useState } from "react"
import { Input } from "@/components/ui/input"
import { fmtAUD } from "@/lib/formatting"
import { parseMoneyInput } from "@/lib/moneyInput"

/**
 * The one money box. Text input with a decimal keypad that accepts commas, `$`
 * and spaces, and shows the value it understood (`= $1,234.50`) underneath.
 * The form posts a hidden field named `name` holding the plain 2dp value, so
 * server actions never see a comma. Invalid text blocks submit via the native
 * validity message.
 * @param props `name` is the posted field; `onValueChange` gets the normalised value.
 */
export function MoneyInput({
  id,
  name,
  defaultValue,
  placeholder = "0.00",
  required,
  disabled,
  className,
  onValueChange,
}: Readonly<{
  id: string
  name: string
  defaultValue?: string | number
  placeholder?: string
  required?: boolean
  disabled?: boolean
  className?: string
  onValueChange?: (normalized: string) => void
}>) {
  const [raw, setRaw] = useState(defaultValue == null ? "" : String(defaultValue))
  const ref = useRef<HTMLInputElement>(null)
  const parsed = parseMoneyInput(raw)
  const invalid = raw.trim() !== "" && !parsed.ok

  useEffect(() => {
    ref.current?.setCustomValidity(invalid ? "Enter an amount like 1234.50" : "")
  }, [invalid])

  return (
    <div className="space-y-1">
      <Input
        ref={ref}
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        className={className}
        value={raw}
        onChange={(e) => {
          setRaw(e.target.value)
          onValueChange?.(parseMoneyInput(e.target.value).normalized)
        }}
      />
      {!disabled && <input type="hidden" name={name} value={parsed.normalized} />}
      <p aria-live="polite" className="min-h-4 text-xs text-muted-foreground">
        {parsed.ok ? `= ${fmtAUD(parsed.cents / 100)}` : invalid ? "Not a valid amount" : ""}
      </p>
    </div>
  )
}
