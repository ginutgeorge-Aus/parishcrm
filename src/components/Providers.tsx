"use client"

import { SessionProvider } from "next-auth/react"
import { AppToaster } from "@/components/ui/AppToaster"

export function Providers({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <SessionProvider>
      {children}
      <AppToaster />
    </SessionProvider>
  )
}
