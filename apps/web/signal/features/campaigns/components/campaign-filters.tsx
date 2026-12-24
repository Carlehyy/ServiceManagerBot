import { type ReactNode } from "react"
import { type FilterOperatorLabels } from "../../../components/reui/filters/filters-operators"
import { createFilterQuery } from "../../../components/reui/filters/filters-query"
import {
  type FilterField,
  type FilterNode,
  type FilterQuery,
  type FilterValueDisplayContext,
} from "../../../components/reui/filters/filters-types"
import { cpaOf, roasOf } from "./campaign-metrics"
import {
  TYPE_LABEL,
  STATUS_LABEL,
  CHANNEL_ORDER,
  CHANNELS,
  COUNTRY_NAME,
  COUNTRY_ORDER,
  OWNER_BY_ID,
  OWNERS,
  STATUS_ORDER,
  TYPE_ORDER,
  type Campaign,
  type CampaignStatus,
  type Channel,
  type CountryCode,
} from "./data"
import {
  ChannelFace,
  CountryFace,
  CountryFlag,
  FirstFacePlus,
  OwnerAvatar,
  OwnerFace,
  StatusFace,
} from "./value-faces"
import {
  MegaphoneIcon,
  CircleDotIcon,
  GlobeIcon,
  TargetIcon,
  UserRoundIcon,
  BanknoteIcon,
  TrendingUp,
  TicketPercentIcon,
} from "lucide-react"

export const EMPTY_FILTER_QUERY: FilterQuery = createFilterQuery()

/** Short operator words keep the dropdown's operator column narrow. */
export const COMPACT_OPERATORS: FilterOperatorLabels = {
  is_any_of: "属于任一项",
  is_none_of: "不属于任一项",
  neq: "不等于",
  gt: "大于",
  gte: "至少",
  lt: "小于",
  lte: "至多",
  between: "介于",
  not_between: "不介于",
  empty: "为空",
  not_empty: "不为空",
}

// prettier-ignore
const FIELD_ICONS = {
  channel: <MegaphoneIcon className="size-4" aria-hidden="true" />,
  status:  <CircleDotIcon className="size-4" aria-hidden="true" />,
  market:  <GlobeIcon className="size-4" aria-hidden="true" />,
  type:    <TargetIcon className="size-4" aria-hidden="true" />,
  owner:   <UserRoundIcon className="size-4" aria-hidden="true" />,
  spend:   <BanknoteIcon className="size-4" aria-hidden="true" />,
  roas:    <TrendingUp className="size-4" aria-hidden="true" />,
  cpa:     <TicketPercentIcon className="size-4" aria-hidden="true" />,
}

/** Option rows show the value's face; a badge face stands in for its label,
 *  which stays for search and the accessible name. */
const FACE_MENU =
  "[&_[data-slot=filter-menu-icon]]:text-foreground [&_[data-slot=filter-menu-icon]+span]:sr-only [&_[role=option]]:min-h-8"

const faceValue =
  (face: (value: string) => ReactNode, empty: string) =>
  ({ values }: FilterValueDisplayContext) => (
    <FirstFacePlus values={values.map(String)} face={face} empty={empty} />
  )

const isChannel = (value: string): value is Channel =>
  CHANNEL_ORDER.some((channel) => channel === value)
const isStatus = (value: string): value is CampaignStatus =>
  STATUS_ORDER.some((status) => status === value)
const isCountry = (value: string): value is CountryCode =>
  COUNTRY_ORDER.some((code) => code === value)

export const CAMPAIGN_FILTER_FIELDS: FilterField[] = [
  {
    id: "channel",
    label: "渠道",
    icon: FIELD_ICONS.channel,
    type: "select",
    options: CHANNEL_ORDER.map((channel) => ({
      value: channel,
      label: CHANNELS[channel].label,
      icon: CHANNELS[channel].logo,
    })),
    renderValue: faceValue(
      (value) => (isChannel(value) ? <ChannelFace channel={value} /> : value),
      "任意渠道"
    ),
  },
  {
    id: "status",
    label: "状态",
    icon: FIELD_ICONS.status,
    type: "select",
    className: FACE_MENU,
    options: STATUS_ORDER.map((status) => ({
      value: status,
      label: STATUS_LABEL[status],
      icon: (
        <span aria-hidden="true">
          <StatusFace status={status} />
        </span>
      ),
    })),
    renderValue: faceValue(
      (value) => (isStatus(value) ? <StatusFace status={value} /> : value),
      "任意状态"
    ),
  },
  {
    id: "market",
    label: "市场",
    icon: FIELD_ICONS.market,
    type: "select",
    searchable: true,
    options: COUNTRY_ORDER.map((code) => ({
      value: code,
      label: COUNTRY_NAME[code],
      keywords: [code],
      icon: <CountryFlag code={code} />,
    })),
    renderValue: faceValue(
      (value) =>
        isCountry(value) ? <CountryFace code={value} named={false} /> : value,
      "任意市场"
    ),
  },
  {
    id: "type",
    label: "类型",
    icon: FIELD_ICONS.type,
    type: "select",
    options: TYPE_ORDER.map((type) => ({ value: type, label: TYPE_LABEL[type] })),
  },
  {
    id: "owner",
    label: "负责人",
    icon: FIELD_ICONS.owner,
    type: "select",
    searchable: true,
    options: OWNERS.map((owner) => ({
      value: owner.id,
      label: owner.name,
      icon: <OwnerAvatar ownerId={owner.id} />,
    })),
    renderValue: faceValue(
      (value) =>
        OWNER_BY_ID.has(value) ? <OwnerFace ownerId={value} /> : value,
      "anyone"
    ),
  },
  {
    id: "spend",
    label: "花费",
    icon: FIELD_ICONS.spend,
    type: "number",
    placeholder: "25000",
  },
  {
    id: "roas",
    label: "ROAS",
    icon: FIELD_ICONS.roas,
    type: "number",
    placeholder: "4",
  },
  {
    id: "cpa",
    label: "CPA",
    icon: FIELD_ICONS.cpa,
    type: "number",
    placeholder: "30",
  },
]

// ── Evaluation ──

function readPath(campaign: Campaign, path: string[]): unknown {
  switch (path[0]) {
    case "owner":
      return campaign.ownerId
    case "roas":
      return Math.round(roasOf(campaign) * 10) / 10
    case "cpa":
      return cpaOf(campaign)
    default:
      return campaign[path[0] as keyof Campaign]
  }
}

const list = (value: unknown) => (Array.isArray(value) ? value : [value])
const num = (value: unknown) => Number(value)
const isBlank = (value: unknown) =>
  value === undefined || value === null || value === ""

const TESTS: Record<string, (actual: unknown, value: unknown) => boolean> = {
  is: (actual, value) => actual === value,
  is_not: (actual, value) => actual !== value,
  is_any_of: (actual, value) => list(value).includes(actual),
  is_none_of: (actual, value) => !list(value).includes(actual),
  eq: (actual, value) => !isBlank(actual) && num(actual) === num(value),
  neq: (actual, value) => isBlank(actual) || num(actual) !== num(value),
  gt: (actual, value) => !isBlank(actual) && num(actual) > num(value),
  gte: (actual, value) => !isBlank(actual) && num(actual) >= num(value),
  lt: (actual, value) => !isBlank(actual) && num(actual) < num(value),
  lte: (actual, value) => !isBlank(actual) && num(actual) <= num(value),
  between: (actual, value) => {
    const [from, to] = list(value).map(num)
    return !isBlank(actual) && num(actual) >= from && num(actual) <= to
  },
  not_between: (actual, value) => {
    const [from, to] = list(value).map(num)
    return isBlank(actual) || num(actual) < from || num(actual) > to
  },
  empty: (actual) => isBlank(actual),
  not_empty: (actual) => !isBlank(actual),
}

/** A rule still being built (no value, half a range) constrains nothing. */
function isIncomplete(operator: string, value: unknown) {
  if (operator === "empty" || operator === "not_empty") return false
  if (isBlank(value)) return true
  return Array.isArray(value) && (value.length === 0 || value.some(isBlank))
}

/** null abstains: an unfinished rule must not satisfy an OR on its own. */
function evaluate(campaign: Campaign, node: FilterNode): boolean | null {
  if (node.type === "group") {
    const votes = node.rules
      .map((child) => evaluate(campaign, child))
      .filter((vote): vote is boolean => vote !== null)
    if (votes.length === 0) return null
    return node.combinator === "and"
      ? votes.every(Boolean)
      : votes.some(Boolean)
  }
  const test = TESTS[node.operator]
  if (!test || isIncomplete(node.operator, node.value)) return null
  const result = test(readPath(campaign, node.path), node.value)
  return node.negated ? !result : result
}

export const matchesCampaignFilters = (campaign: Campaign, query: FilterNode) =>
  evaluate(campaign, query) ?? true
