"use client"

import * as React from "react"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"

function InputGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        "group/input-group relative flex h-10 w-full min-w-0 items-center rounded-[10px] border border-input bg-card transition-[color,box-shadow] has-[>textarea]:h-auto",
        "has-[>[data-slot=input-group-control]:focus-visible]:border-ring has-[>[data-slot=input-group-control]:focus-visible]:ring-3 has-[>[data-slot=input-group-control]:focus-visible]:ring-ring/15",
        "has-[>[data-slot=input-group-control]:disabled]:bg-secondary has-[>[data-slot=input-group-control]:disabled]:text-muted-foreground",
        "has-[>[data-slot=input-group-control][aria-invalid=true]]:border-destructive has-[>[data-slot=input-group-control][aria-invalid=true]]:ring-3 has-[>[data-slot=input-group-control][aria-invalid=true]]:ring-destructive/20",
        className
      )}
      {...props}
    />
  )
}

function InputGroupInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        "flex-1 rounded-none border-0 bg-transparent focus-visible:border-transparent focus-visible:ring-0 disabled:bg-transparent",
        className
      )}
      {...props}
    />
  )
}

function InputGroupTextarea({
  className,
  ...props
}: React.ComponentProps<typeof Textarea>) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        "flex-1 rounded-none border-0 bg-transparent font-normal focus-visible:border-transparent focus-visible:ring-0 disabled:bg-transparent",
        className
      )}
      {...props}
    />
  )
}

function InputGroupAddon({
  className,
  align = "inline-start",
  ...props
}: React.ComponentProps<"div"> & {
  align?: "inline-start" | "inline-end" | "block-start" | "block-end"
}) {
  return (
    <div
      data-slot="input-group-addon"
      data-align={align}
      className={cn(
        "flex h-full items-center justify-center gap-1.5 px-3 text-sm text-muted-foreground select-none [&>svg]:pointer-events-none [&>svg]:shrink-0 [&>svg:not([class*='size-'])]:size-4",
        "data-[align=inline-end]:order-last data-[align=block-start]:order-first data-[align=block-end]:order-last data-[align=block-start]:w-full data-[align=block-end]:w-full",
        "has-[>[data-slot=input-group-button]]:px-1.5",
        className
      )}
      {...props}
    />
  )
}

function InputGroupText({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="input-group-text"
      className={cn(
        "flex items-center gap-2 text-sm text-muted-foreground [&>svg]:pointer-events-none [&>svg]:shrink-0 [&>svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

function InputGroupButton({
  className,
  type = "button",
  variant = "ghost",
  size = "icon-sm",
  ...props
}: React.ComponentProps<typeof Button>) {
  return (
    <Button
      data-slot="input-group-button"
      type={type}
      variant={variant}
      size={size}
      className={cn(className)}
      {...props}
    />
  )
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
}
