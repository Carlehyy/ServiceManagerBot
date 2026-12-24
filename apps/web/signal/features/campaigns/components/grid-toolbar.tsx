import { type RefObject } from "react"
import { Badge } from "../../../components/reui/badge"
import { Filters } from "../../../components/reui/filters/filters"
import { countFilterRules } from "../../../components/reui/filters/filters-query"
import type { FilterQuery } from "../../../components/reui/filters/filters-types"

import { Button } from "../../../components/ui/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "../../../components/ui/input-group"

import { CAMPAIGN_FILTER_FIELDS, COMPACT_OPERATORS } from "./campaign-filters"
import { ColumnsMenu } from "./columns-menu"
import { UI_ICONS } from "./icons"
import { SettingsMenu, type GridSettings } from "./settings-menu"

interface GridToolbarProps {
  searchRef: RefObject<HTMLInputElement | null>
  searchQuery: string
  onSearchChange: (value: string) => void
  filterQuery: FilterQuery
  onFiltersChange: (query: FilterQuery) => void
  onClearFilters: () => void
  visibleColumns: string[]
  onVisibleColumnsChange: (ids: string[]) => void
  settings: GridSettings
  onSettingsChange: (patch: Partial<GridSettings>) => void
  onResetColumns: () => void
}

export function GridToolbar({
  searchRef,
  searchQuery,
  onSearchChange,
  filterQuery,
  onFiltersChange,
  onClearFilters,
  visibleColumns,
  onVisibleColumnsChange,
  settings,
  onSettingsChange,
  onResetColumns,
}: GridToolbarProps) {
  const ruleCount = countFilterRules(filterQuery)
  const hasActiveFilters = searchQuery.trim().length > 0 || ruleCount > 0

  return (
    <div className="flex flex-wrap items-center gap-2 px-(--frame-panel-header-px) py-(--frame-panel-header-py)">
      <InputGroup className="w-full sm:w-72">
        <InputGroupAddon align="inline-start">
          {UI_ICONS.search}
        </InputGroupAddon>
        <InputGroupInput
          ref={searchRef}
          placeholder="搜索活动、ID、市场…"
          aria-label="搜索广告活动"
          value={searchQuery}
          onChange={(event) => onSearchChange(event.target.value)}
        />
        {searchQuery.length > 0 ? (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              aria-label="清除搜索"
              size="icon-xs"
              onClick={() => onSearchChange("")}
            >
              {UI_ICONS.close}
            </InputGroupButton>
          </InputGroupAddon>
        ) : null}
      </InputGroup>

      {/* The dropdown builder: rules and AND/OR groups in one popover. Widths
          fit COMPACT_OPERATORS. */}
      <Filters
        variant="advanced"
        advancedMode="popover"
        advancedAlign="start"
        size="sm"
        fields={CAMPAIGN_FILTER_FIELDS}
        operatorLabels={COMPACT_OPERATORS}
        className="w-lg [--filter-field-width:7.5rem] [--filter-operator-width:6.5rem] [--filter-value-width:8rem]"
        query={filterQuery}
        onQueryChange={onFiltersChange}
        trigger={
          <Button
            type="button"
            variant="outline"
            aria-label={
              ruleCount > 0
                ? `筛选， ${ruleCount} 条规则`
                : "筛选"
            }
          >
            {UI_ICONS.filter}
            <span className="max-sm:sr-only">筛选</span>
            {ruleCount > 0 ? (
              <Badge variant="outline" radius="full" className="tabular-nums">
                {ruleCount}
              </Badge>
            ) : null}
          </Button>
        }
      />

      {hasActiveFilters ? (
        <Button
          type="button"
          variant="ghost"
          className="text-muted-foreground"
          onClick={onClearFilters}
        >
          {UI_ICONS.clearFilter}
          清除
        </Button>
      ) : null}

      <div className="ms-auto flex shrink-0 items-center gap-2">
        <ColumnsMenu
          value={visibleColumns}
          onValueChange={onVisibleColumnsChange}
        />
        <SettingsMenu
          settings={settings}
          onChange={onSettingsChange}
          onReset={onResetColumns}
        />
      </div>
    </div>
  )
}
