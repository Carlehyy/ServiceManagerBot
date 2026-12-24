import { Button } from "../../../components/ui/button"
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
} from "../../../components/ui/field"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../components/ui/popover"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select"
import { Switch } from "../../../components/ui/switch"

import { UI_ICONS } from "./icons"

type GridDensity = "compact" | "comfortable"

export interface GridSettings {
  density: GridDensity
  columnLines: boolean
  rowStripes: boolean
  resizable: boolean
  movable: boolean
}

// Resizable stays on by default: Campaign's meta.autoSize only absorbs the
// free width while the grid's columns are resizable.
export const DEFAULT_GRID_SETTINGS: GridSettings = {
  density: "compact",
  columnLines: false,
  rowStripes: false,
  resizable: true,
  movable: false,
}

const DENSITY_OPTIONS: { value: GridDensity; label: string }[] = [
  { value: "compact", label: "紧凑" },
  { value: "comfortable", label: "舒适" },
]

const ID = "data-grid-advanced-1-settings"

function SwitchRow({
  id,
  label,
  checked,
  onCheckedChange,
}: {
  id: string
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <Field
      orientation="horizontal"
      className="min-h-9 items-center justify-between gap-3"
    >
      <FieldLabel htmlFor={id} className="text-sm font-normal">
        {label}
      </FieldLabel>
      <Switch
        id={id}
        size="sm"
        checked={checked}
        onCheckedChange={onCheckedChange}
      />
    </Field>
  )
}

export function SettingsMenu({
  settings,
  onChange,
  onReset,
}: {
  settings: GridSettings
  onChange: (patch: Partial<GridSettings>) => void
  onReset: () => void
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button type="button" variant="outline" aria-label="设置">
            {UI_ICONS.settings}
            <span className="max-sm:sr-only">设置</span>
          </Button>
        }
      />
      <PopoverContent align="end" className="w-72 p-0">
        <FieldGroup className="gap-3 px-3.5 py-3">
          <FieldSet className="gap-1">
            <FieldLegend variant="label">外观</FieldLegend>
            <Field
              orientation="horizontal"
              className="min-h-9 items-center justify-between gap-3"
            >
              <FieldLabel
                htmlFor={`${ID}-density`}
                className="text-sm font-normal"
              >
                密度
              </FieldLabel>
              <Select
                value={settings.density}
                items={DENSITY_OPTIONS}
                onValueChange={(value) => {
                  const next = DENSITY_OPTIONS.find(
                    (option) => option.value === value
                  )
                  if (next) onChange({ density: next.value })
                }}
              >
                {/* w-36 equals the popup's min-width, so it lands on the trigger. */}
                <SelectTrigger
                  id={`${ID}-density`}
                  size="sm"
                  className="w-36 shrink-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start" alignItemWithTrigger={false}>
                  <SelectGroup>
                    {DENSITY_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <SwitchRow
              id={`${ID}-column-lines`}
              label="列分隔线"
              checked={settings.columnLines}
              onCheckedChange={(columnLines) => onChange({ columnLines })}
            />
            <SwitchRow
              id={`${ID}-row-stripes`}
              label="斑马纹"
              checked={settings.rowStripes}
              onCheckedChange={(rowStripes) => onChange({ rowStripes })}
            />
          </FieldSet>
          <FieldSeparator />
          <FieldSet className="gap-1">
            <FieldLegend variant="label">列</FieldLegend>
            <SwitchRow
              id={`${ID}-resizable`}
              label="调整列宽"
              checked={settings.resizable}
              onCheckedChange={(resizable) => onChange({ resizable })}
            />
            <SwitchRow
              id={`${ID}-movable`}
              label="移动列"
              checked={settings.movable}
              onCheckedChange={(movable) => onChange({ movable })}
            />
          </FieldSet>
          <FieldSeparator />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full"
            onClick={onReset}
          >
            {UI_ICONS.reset}
            重置列
          </Button>
        </FieldGroup>
      </PopoverContent>
    </Popover>
  )
}
