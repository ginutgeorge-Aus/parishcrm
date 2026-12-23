"use client"

import { upsertSetting } from "@/lib/actions/settings"
import { IDLE_TIMEOUT_OPTIONS_LIST } from "@/lib/settingsConstants"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { FormFeedback } from "@/components/ui/FormFeedback"
import { APP_CURRENCY } from "@/lib/appConfig"
import { CARD_FEE_COST } from "@/lib/cardFeeCost"
import { MAX_BANK_ACCOUNT_NAME } from "@/lib/sundaySchoolPayment"
import { useKeepFormValues } from "@/components/shared/useKeepFormValues"
import { useFormDirty } from "./unsavedChanges"
import { SettingsCard } from "./ui/SettingsCard"
import { SettingsRow, joinDescribedBy } from "./ui/SettingsRow"

type Props = {
  ownerNotificationEmail: string
  membershipSecretaryEmail: string
  idleTimeoutMinutes: number
  cardFeePercent: string
  cardFeeFixed: string
  /** Sunday School fee per child in dollars ("" = no fee) and the bank details parents transfer to. */
  sundaySchoolFeePerChild?: string
  sundaySchoolBankBsb?: string
  sundaySchoolBankAccount?: string
  sundaySchoolBankAccountName?: string
  /** Sunday School fee rows (Sunday School parent registration on). Default false. */
  showSundaySchoolFee?: boolean
  /** Membership Applications row (Membership forms on). Default true. */
  showMembership?: boolean
  /** Card Processing Fee rows (Events on). Default true. */
  showCardFee?: boolean
}

type KeepFn = (name: string, fallback: string) => string

/** Renders a setting's input(s); `describedBy` links the description and any save error. */
type ControlFn = (keep: KeepFn, describedBy: string | undefined) => React.ReactNode

/**
 * One app setting saved on its own: a `<form>` holding one `SettingsRow` whose
 * control is the input plus an inline Save button. Owns its dirty tracking.
 * @param props.settingKey the AppSetting key posted as the hidden `key` field
 * @param props.label row label
 * @param props.description row helper text
 * @param props.htmlFor id of the control inside `control`
 * @param props.confirmCost when set, shows an "allow above cost" checkbox posted as `confirmAboveCost` (AUD-4-18)
 * @param props.control renders the input(s); receives the keep-values helper and the `aria-describedby` value
 */
function SettingRow({
  settingKey, label, description, htmlFor, control, confirmCost,
}: Readonly<{
  confirmCost?: string
  settingKey: string
  label: string
  description: React.ReactNode
  htmlFor: string
  control: ControlFn
}>) {
  const [state, formAction, isPending, keep, keepChecked] = useKeepFormValues(upsertSetting)
  const { ref } = useFormDirty(state)
  const errorId = `${htmlFor}-error`
  return (
    <form ref={ref} action={formAction}>
      <input type="hidden" name="key" value={settingKey} />
      <SettingsRow label={label} description={description} htmlFor={htmlFor}>
        {(descId) => (
          <>
            <div className="flex gap-2">
              {control(keep, joinDescribedBy(descId, state && "error" in state && state.error && errorId))}
              <Button type="submit" disabled={isPending}>{isPending ? "Saving…" : "Save"}</Button>
            </div>
            {confirmCost && (
              <label htmlFor={`${htmlFor}-confirm`} className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                {/* Keyed + kept: React resets an uncontrolled checkbox after every action, so a rejected save would silently untick it; a successful one resets to unticked. */}
                <input
                  key={String(keepChecked("confirmAboveCost", false))}
                  id={`${htmlFor}-confirm`}
                  type="checkbox"
                  name="confirmAboveCost"
                  value="true"
                  defaultChecked={keepChecked("confirmAboveCost", false)}
                />
                Allow above Stripe&apos;s cost ({confirmCost})
              </label>
            )}
            <FormFeedback id={errorId} state={state} hideSuccess />
          </>
        )}
      </SettingsRow>
    </form>
  )
}

/**
 * General app settings: owner alert email, membership alert email, idle
 * timeout and card fee. Feature-owned rows hide while their feature is off.
 * Each setting saves on its own.
 * @param props the current saved values and feature gates
 */
export function AppSettingsForm({
  ownerNotificationEmail, membershipSecretaryEmail, idleTimeoutMinutes, cardFeePercent, cardFeeFixed,
  sundaySchoolFeePerChild = "", sundaySchoolBankBsb = "", sundaySchoolBankAccount = "", sundaySchoolBankAccountName = "", showSundaySchoolFee = false,
  showMembership = true, showCardFee = true,
}: Readonly<Props>) {
  return (
    <SettingsCard title="App settings" description="Alerts, sign-out timing and fees. Each setting saves on its own.">
      <SettingRow
        settingKey="ownerNotificationEmail"
        label="Notification email address"
        htmlFor="owner-email"
        description="Receives failed-login alerts, public feedback messages, email-delivery-failure alerts and Stripe payment alerts. Leave blank to disable notifications."
        control={(keep, describedBy) => (
          <Input
            id="owner-email"
            aria-describedby={describedBy}
            name="value"
            type="email"
            defaultValue={keep("value", ownerNotificationEmail)}
            placeholder="owner@example.com"
            className="md:w-64"
          />
        )}
      />
      {showMembership && (
        <SettingRow
          settingKey="membershipSecretaryEmail"
          label="Secretary email address(es)"
          htmlFor="membership-email"
          description="Where to email an alert when a new public membership application arrives. Separate multiple addresses with commas. Leave blank to fall back to the church email."
          control={(keep, describedBy) => (
            <Input
              id="membership-email"
              aria-describedby={describedBy}
              name="value"
              type="text"
              defaultValue={keep("value", membershipSecretaryEmail)}
              placeholder="secretary@example.com, admin@example.com"
              className="md:w-64"
            />
          )}
        />
      )}
      <SettingRow
        settingKey="SESSION_IDLE_TIMEOUT_MINUTES"
        label="Idle timeout"
        htmlFor="idle-timeout"
        description="Automatically sign out inactive users after this period."
        control={(keep, describedBy) => {
          const value = keep("value", String(idleTimeoutMinutes))
          // Keyed: a select's default only applies on mount, so remount to show the kept choice after the form reset
          return (
            <Select key={value} name="value" defaultValue={value}>
              <SelectTrigger id="idle-timeout" aria-describedby={describedBy} className="w-full md:w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {IDLE_TIMEOUT_OPTIONS_LIST.map((m) => (
                  <SelectItem key={m} value={String(m)}>{m} minutes</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )
        }}
      />
      {showCardFee && (
        <>
          <SettingRow
            settingKey="cardFeePercent"
            confirmCost={`${CARD_FEE_COST.percent}%`}
            label="Card processing fee: percent (%)"
            htmlFor="card-fee-percent"
            description="The blended Stripe fee used to gross up paid-event totals when an event opts to pass the card fee to the registrant. Update when Stripe changes its pricing."
            control={(keep, describedBy) => (
              <Input
                id="card-fee-percent"
                aria-describedby={describedBy}
                name="value"
                type="number"
                step="0.01"
                min={0}
                max={10}
                defaultValue={keep("value", cardFeePercent)}
                placeholder="1.7"
                className="md:w-32"
              />
            )}
          />
          <SettingRow
            settingKey="cardFeeFixed"
            confirmCost={`$${CARD_FEE_COST.fixed.toFixed(2)}`}
            label={`Card processing fee: fixed (${APP_CURRENCY})`}
            htmlFor="card-fee-fixed"
            description="The fixed part of the card fee, added to each card payment."
            control={(keep, describedBy) => (
              <Input
                id="card-fee-fixed"
                aria-describedby={describedBy}
                name="value"
                type="number"
                step="0.01"
                min={0}
                max={5}
                defaultValue={keep("value", cardFeeFixed)}
                placeholder="0.30"
                className="md:w-32"
              />
            )}
          />
        </>
      )}
      {showSundaySchoolFee && (
        <>
          <SettingRow
            settingKey="sundaySchoolFeePerChild"
            label={`Sunday School fee per child (${APP_CURRENCY})`}
            htmlFor="ss-fee"
            description="Charged per child on the public registration form; parents then choose card or bank transfer. Leave blank for no fee (the form asks for no payment)."
            control={(keep, describedBy) => (
              <Input id="ss-fee" aria-describedby={describedBy} name="value" inputMode="decimal" defaultValue={keep("value", sundaySchoolFeePerChild)} placeholder="25.00" className="md:w-32" />
            )}
          />
          <SettingRow
            settingKey="sundaySchoolBankBsb"
            label="Sunday School bank BSB"
            htmlFor="ss-bsb"
            description="Shown to parents who choose bank transfer. Bank transfer needs both a BSB and an account number."
            control={(keep, describedBy) => (
              <Input id="ss-bsb" aria-describedby={describedBy} name="value" maxLength={20} defaultValue={keep("value", sundaySchoolBankBsb)} placeholder="000-000" className="md:w-40" />
            )}
          />
          <SettingRow
            settingKey="sundaySchoolBankAccount"
            label="Sunday School bank account number"
            htmlFor="ss-account"
            description="The account parents transfer the fee to."
            control={(keep, describedBy) => (
              <Input id="ss-account" aria-describedby={describedBy} name="value" maxLength={20} defaultValue={keep("value", sundaySchoolBankAccount)} placeholder="12345678" className="md:w-48" />
            )}
          />
          <SettingRow
            settingKey="sundaySchoolBankAccountName"
            label="Sunday School bank account name"
            htmlFor="ss-account-name"
            description="Optional. The name on the account, shown to parents so the transfer matches."
            control={(keep, describedBy) => (
              <Input id="ss-account-name" aria-describedby={describedBy} name="value" maxLength={MAX_BANK_ACCOUNT_NAME} defaultValue={keep("value", sundaySchoolBankAccountName)} className="md:w-72" />
            )}
          />
        </>
      )}
    </SettingsCard>
  )
}
