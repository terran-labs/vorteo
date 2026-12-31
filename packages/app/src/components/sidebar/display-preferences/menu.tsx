import {
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  ArrowDownUp,
  CalendarClock,
  Captions,
  Hash,
  Circle,
  CircleCheck,
  CircleDashed,
  Clock,
  Diff,
  Eye,
  EyeOff,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  GripVertical,
  Layers,
  MessageSquare,
  Rows3,
  Server,
  Settings,
  Tag,
  Type,
  X,
} from "lucide-react-native";
import {
  MenuItem,
  MenuSeparator,
  MenuSubTrigger,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import { ThreadOrderToggle } from "../thread-order-toggle";
import { HostStatusDot } from "@/components/host-status-dot";
import { useHosts } from "@/runtime/host-runtime";
import { useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { showSidebarList, useSidebarListMode } from "@/folders-view/directories/sidebar-list-mode";
import { useHasThreadSections } from "@/components/sidebar/thread-sections";
import { ProjectIconView } from "@/components/project-icon-view";
import { useProjectIcons } from "@/projects/icons";
import { resolveSidebarProjectIconTargets } from "@/utils/sidebar-project-row-model";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { Theme } from "@/styles/theme";
import {
  hasActiveSidebarLabelFilter,
  SIDEBAR_UNLABELLED_LABEL_KEY,
  type SidebarListMode,
} from "@/stores/sidebar-view-store";
import { workspaceLabelKey, type WorkspaceLabelColor } from "@getpaseo/protocol/workspace-labels";
import type { WorkspaceTitleSource } from "@/hooks/use-settings";
import { SIDEBAR_CHECKS_DISPLAYS, type SidebarChecksDisplay } from "./checks-display";
import { useSidebarDisplayPreferences, type SidebarTrailingChoice } from "./model";
import { SIDEBAR_ROW_ITEMS, type SidebarRowItem } from "./row-items";
import { useWorkspaceLabelProjection } from "@/workspace-labels";
import { WorkspaceLabelDot } from "@/workspace-labels/swatch";
import { WorkspaceLabelManagerModal } from "@/workspace-labels/manager-modal";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** CI's mark: the subject of the checks row, and the shape the icon-only option leaves behind. */
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedCircle = withUnistyles(Circle);
const ThemedLayers = withUnistyles(Layers);
const ThemedArrowDownUp = withUnistyles(ArrowDownUp);
const ThemedType = withUnistyles(Type);
const ThemedEye = withUnistyles(Eye);
const ThemedServer = withUnistyles(Server);
const ThemedFolder = withUnistyles(Folder);
const ThemedTag = withUnistyles(Tag);
const ThemedGripVertical = withUnistyles(GripVertical);
const ThemedCalendarClock = withUnistyles(CalendarClock);
const ThemedMessageSquare = withUnistyles(MessageSquare);
const ThemedX = withUnistyles(X);
const ThemedSettings = withUnistyles(Settings);

/** Fits the item's 16pt leading slot with a hair of room, matching the trailing check. */
const OPTION_ICON_SIZE = 14;

const ROOT_LEADING_ICONS = {
  grouping: <ThemedLayers size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  sort: <ThemedArrowDownUp size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  titleSource: <ThemedType size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  show: <ThemedEye size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  hostFilter: <ThemedServer size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  projectFilter: <ThemedFolder size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  labelFilter: <ThemedTag size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
};

const SORT_OPTION_ICONS = {
  manual: <ThemedGripVertical size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  created: <ThemedCalendarClock size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
  lastPrompt: <ThemedMessageSquare size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
};

const CLEAR_FILTER_ICON = <ThemedX size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />;
const MANAGE_LABELS_ICON = <ThemedSettings size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />;
const ALL_PROJECTS_ICON = <ThemedFolder size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />;
const ALL_HOSTS_ICON = <ThemedServer size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />;

/**
 * Unlabelled's stand-in for a color dot: the same circle at the same size, hollow.
 *
 * 11 rather than the dot's 10 because lucide draws a `size` box and puts a stroked r=10-of-24
 * circle inside it, so the ring's outer edge lands on the dots' edge at 11 and 1pt short at 10.
 * The glyphs are what have to agree here, not the boxes they are centred in.
 */
const UNLABELLED_MARK = <ThemedCircle size={11} uniProps={mutedIconMapping} />;

type OptionIcon = ComponentType<{
  size: number;
  uniProps: (theme: Theme) => { color: string };
}>;

// Options carry icons; the root rows deliberately do not. The root is four labels with their
// current values, and a column of icons there would be decoration competing with the values.
const GROUPING_ICONS: Record<SidebarListMode, OptionIcon> = {
  project: withUnistyles(Folder),
  status: withUnistyles(CircleDashed),
  recent: withUnistyles(Rows3),
};

const TITLE_SOURCE_ICONS: Record<WorkspaceTitleSource, OptionIcon> = {
  title: withUnistyles(Type),
  branch: withUnistyles(GitBranch),
};

// The same marks these things carry on the workspace row itself, so the menu and the row it
// configures name each item the same way twice.
const ROW_ITEM_ICONS: Record<SidebarRowItem, OptionIcon> = {
  branch: withUnistyles(GitBranch),
  project: withUnistyles(Folder),
  host: withUnistyles(Server),
  changeRequest: withUnistyles(GitPullRequest),
  services: withUnistyles(Globe),
  labels: withUnistyles(Tag),
  activityBadges: withUnistyles(Hash),
};

// These mark how much of the row an option spends, not what CI is, so they are the shapes each
// answer produces: a glyph with words beside it, the glyph on its own, nothing.
const CHECKS_DISPLAY_ICONS: Record<SidebarChecksDisplay, OptionIcon> = {
  iconAndText: withUnistyles(Captions),
  icon: ThemedCircleCheck,
  none: withUnistyles(EyeOff),
};

const TRAILING_ICONS: Record<SidebarTrailingChoice, OptionIcon> = {
  diff: withUnistyles(Diff),
  timestamp: withUnistyles(Clock),
};

const GROUPING_MODES: readonly SidebarListMode[] = ["project", "status"];
/** Recent lists threads, so it is offered where a Host files them. */
const FOLDER_GROUPING_MODES: readonly SidebarListMode[] = ["project", "recent", "status"];
const TITLE_SOURCES: readonly WorkspaceTitleSource[] = ["title", "branch"];
const TRAILING_CHOICES: readonly SidebarTrailingChoice[] = ["diff", "timestamp"];

const GROUPING_LABEL_KEYS: Record<SidebarListMode, string> = {
  project: "sidebar.display.grouping.project",
  status: "sidebar.display.grouping.status",
  recent: "sidebar.listHeader.recent",
};

/** Grouping by project draws the folder sidebar where a Host files threads, so it reads "Folder". */
const FOLDER_GROUPING_LABELS: Partial<Record<SidebarListMode, string>> = { project: "Folder" };

const TITLE_SOURCE_LABEL_KEYS: Record<WorkspaceTitleSource, string> = {
  title: "sidebar.display.titleSource.title",
  branch: "sidebar.display.titleSource.branch",
};

const ROW_ITEM_LABEL_KEYS: Record<SidebarRowItem, string> = {
  branch: "sidebar.display.show.branch",
  project: "sidebar.display.show.project",
  host: "sidebar.display.show.host",
  changeRequest: "sidebar.display.show.changeRequest",
  services: "sidebar.display.show.services",
  labels: "sidebar.display.show.labels",
  activityBadges: "sidebar.display.show.activityBadges",
};

const CHECKS_DISPLAY_LABEL_KEYS: Record<SidebarChecksDisplay, string> = {
  iconAndText: "sidebar.display.checks.iconAndText",
  icon: "sidebar.display.checks.icon",
  none: "sidebar.display.checks.none",
};

const TRAILING_LABEL_KEYS: Record<SidebarTrailingChoice, string> = {
  diff: "sidebar.display.show.diff",
  timestamp: "sidebar.display.show.timestamp",
};

/**
 * What the sidebar shows and how it is arranged, as a group inside the sidebar's main menu.
 * Choices keep the menu open, so several preferences change in one visit.
 *
 * The root is one row per decision with its current value; the options live a level down. The
 * shape is deliberate — every option of every decision on one surface is what this menu used to
 * be, and it grew a row for each host on top of that.
 */
export function useSidebarDisplayPreferenceSection(): {
  /** Drill-down pages for the host menu's `pages`. */
  pages: MenuPageDefinition[];
  /** Root rows, one per decision with its current value. */
  rows: ReactElement;
  /** The label manager the Labels page opens; render it beside the menu. */
  modal: ReactElement;
} {
  const { t } = useTranslation();
  const preferences = useSidebarDisplayPreferences();
  const grouping = useSidebarListMode();

  const hosts = useHosts();
  // `allProjects`, never `projects`: the model's `projects` is already filtered, so a picker fed
  // from it would lose the row that undoes the filter as soon as the filter narrowed to one.
  const { allProjects, resolvedProjectFilters, workspaceSortSupported } = useSidebarModel();
  const { labels } = useWorkspaceLabelProjection();
  const [managerOpen, setManagerOpen] = useState(false);
  const openManager = useCallback(() => setManagerOpen(true), []);
  const closeManager = useCallback(() => setManagerOpen(false), []);

  // The headings of the two thread lists choose between them, so only a frame without them asks.
  const offersGrouping = !useHasThreadSections();
  const showHostFilter = hosts.length > 1;
  // Where the folder sidebar is drawn, grouping reads "Folder" and the project filter is not
  // offered, unless one is still set and needs a way to be cleared.
  const folderWords = useThreadFoldersSupported();
  const groupingLabels = folderWords ? FOLDER_GROUPING_LABELS : undefined;
  // One project is the whole sidebar, so filtering to it is a no-op with a menu row attached.
  const showProjectFilter =
    allProjects.length > 1 && (!folderWords || preferences.projectFilters.length > 0);
  // Nothing to filter by means no row at all. The active-filter half is not redundant: the merged
  // catalog only counts hosts that are online, so a host dropping off would otherwise take away
  // the only way back to a filter that is still hiding workspaces.
  const showLabelFilter = labels.length > 0 || hasActiveSidebarLabelFilter(preferences.labelFilter);

  const pages = useMemo<MenuPageDefinition[]>(() => {
    const definitions: MenuPageDefinition[] = [
      {
        id: "titleSource",
        title: t("sidebar.display.titleSource.label"),
        content: (
          <OptionList
            values={TITLE_SOURCES}
            icons={TITLE_SOURCE_ICONS}
            labelKeys={TITLE_SOURCE_LABEL_KEYS}
            selectedValue={preferences.titleSource}
            onSelect={preferences.setTitleSource}
            testIDPrefix="sidebar-workspace-title-source"
          />
        ),
      },
      {
        id: "show",
        title: t("sidebar.display.show.label"),
        content: <ShowPage preferences={preferences} />,
      },
      {
        id: "checks",
        title: t("sidebar.display.show.checks"),
        content: (
          <OptionList
            values={SIDEBAR_CHECKS_DISPLAYS}
            icons={CHECKS_DISPLAY_ICONS}
            labelKeys={CHECKS_DISPLAY_LABEL_KEYS}
            selectedValue={preferences.checksDisplay}
            onSelect={preferences.setChecksDisplay}
            testIDPrefix="sidebar-checks-display"
          />
        ),
      },
    ];

    if (offersGrouping) {
      definitions.push({
        id: "grouping",
        title: t("sidebar.display.grouping.label"),
        content: (
          <OptionList
            values={folderWords ? FOLDER_GROUPING_MODES : GROUPING_MODES}
            icons={GROUPING_ICONS}
            labelKeys={GROUPING_LABEL_KEYS}
            labels={groupingLabels}
            selectedValue={grouping}
            onSelect={showSidebarList}
            testIDPrefix="sidebar-grouping"
          />
        ),
      });
    }

    if (grouping === "project") {
      definitions.push({
        id: "sort",
        title: t("sidebar.display.sort.label"),
        content: (
          <SortPage preferences={preferences} automaticSortSupported={workspaceSortSupported} />
        ),
      });
    }

    if (showHostFilter) {
      definitions.push({
        id: "hostFilter",
        title: t("sidebar.display.hostFilter.label"),
        content: <HostFilterPage preferences={preferences} hosts={hosts} />,
      });
    }
    if (showProjectFilter) {
      definitions.push({
        id: "projectFilter",
        title: t("sidebar.display.projectFilter.label"),
        content: (
          <ProjectFilterPage
            projects={allProjects}
            resolvedProjectFilters={resolvedProjectFilters}
            preferences={preferences}
          />
        ),
      });
    }
    if (showLabelFilter) {
      definitions.push({
        id: "labelFilter",
        title: t("workspaceLabels.title"),
        content: (
          <LabelFilterPage labels={labels} preferences={preferences} onManage={openManager} />
        ),
      });
    }
    return definitions;
  }, [
    t,
    preferences,
    offersGrouping,
    workspaceSortSupported,
    hosts,
    showHostFilter,
    showProjectFilter,
    groupingLabels,
    folderWords,
    grouping,
    allProjects,
    resolvedProjectFilters,
    showLabelFilter,
    labels,
    openManager,
  ]);

  const rows = (
    <>
      {offersGrouping ? (
        <MenuSubTrigger
          id="grouping"
          leading={ROOT_LEADING_ICONS.grouping}
          value={groupingLabels?.[grouping] ?? t(GROUPING_LABEL_KEYS[grouping])}
          testID="sidebar-display-grouping"
        >
          {t("sidebar.display.grouping.label")}
        </MenuSubTrigger>
      ) : null}
      {grouping === "project" ? (
        <MenuSubTrigger
          id="sort"
          leading={ROOT_LEADING_ICONS.sort}
          value={t(
            `sidebar.display.sort.${workspaceSortSupported ? preferences.workspaceSort : "manual"}`,
          )}
        >
          {t("sidebar.display.sort.label")}
        </MenuSubTrigger>
      ) : null}
      <ThreadOrderToggle grouping={grouping} />
      <MenuSubTrigger
        id="titleSource"
        leading={ROOT_LEADING_ICONS.titleSource}
        value={t(TITLE_SOURCE_LABEL_KEYS[preferences.titleSource])}
        testID="sidebar-display-title-source"
      >
        {t("sidebar.display.titleSource.label")}
      </MenuSubTrigger>
      <MenuSubTrigger id="show" leading={ROOT_LEADING_ICONS.show} testID="sidebar-display-show">
        {t("sidebar.display.show.label")}
      </MenuSubTrigger>
      {showHostFilter ? (
        <>
          <MenuSeparator />
          {/* A filtered sidebar looks like workspaces went missing, so the branch says so
          from the root rather than making you open it to find out. */}
          <MenuSubTrigger
            id="hostFilter"
            leading={ROOT_LEADING_ICONS.hostFilter}
            indicator={preferences.hostFilters.length > 0}
            testID="sidebar-display-host-filter"
          >
            {t("sidebar.display.hostFilter.label")}
          </MenuSubTrigger>
        </>
      ) : null}
      {showProjectFilter ? (
        <>
          {/* Host and Project narrow the same list, so they read as one block. The separator
          belongs above whichever of the two is showing first — with a single host there is
          no Host row and Project is what has to carry it. */}
          {showHostFilter ? null : <MenuSeparator />}
          <MenuSubTrigger
            id="projectFilter"
            leading={ROOT_LEADING_ICONS.projectFilter}
            indicator={resolvedProjectFilters.length > 0}
            testID="sidebar-display-project-filter"
          >
            {t("sidebar.display.projectFilter.label")}
          </MenuSubTrigger>
        </>
      ) : null}
      {showLabelFilter ? (
        <>
          <MenuSeparator />
          <MenuSubTrigger
            id="labelFilter"
            leading={ROOT_LEADING_ICONS.labelFilter}
            indicator={hasActiveSidebarLabelFilter(preferences.labelFilter)}
            testID="sidebar-display-label-filter"
          >
            {t("workspaceLabels.title")}
          </MenuSubTrigger>
        </>
      ) : null}
    </>
  );
  return {
    pages,
    rows,
    modal: <WorkspaceLabelManagerModal visible={managerOpen} onClose={closeManager} />,
  };
}

function SortPage({
  preferences,
  automaticSortSupported,
}: {
  preferences: Preferences;
  automaticSortSupported: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const { setWorkspaceSort } = preferences;
  const selectManual = useCallback(() => setWorkspaceSort("manual"), [setWorkspaceSort]);
  const selectCreated = useCallback(() => setWorkspaceSort("created"), [setWorkspaceSort]);
  const selectLastPrompt = useCallback(() => setWorkspaceSort("lastPrompt"), [setWorkspaceSort]);
  return (
    <>
      <MenuItem
        leading={SORT_OPTION_ICONS.manual}
        closeOnSelect={false}
        selected={!automaticSortSupported || preferences.workspaceSort === "manual"}
        onSelect={selectManual}
      >
        {t("sidebar.display.sort.manual")}
      </MenuItem>
      {automaticSortSupported ? (
        <>
          <MenuItem
            leading={SORT_OPTION_ICONS.created}
            closeOnSelect={false}
            selected={preferences.workspaceSort === "created"}
            onSelect={selectCreated}
          >
            {t("sidebar.display.sort.created")}
          </MenuItem>
          <MenuItem
            leading={SORT_OPTION_ICONS.lastPrompt}
            closeOnSelect={false}
            selected={preferences.workspaceSort === "lastPrompt"}
            onSelect={selectLastPrompt}
          >
            {t("sidebar.display.sort.lastPrompt")}
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

/**
 * Every label you could filter by, wherever it lives, one row each.
 *
 * The catalog is the merged cross-host one on purpose: a workspace row draws its label in its own
 * host's color because it would otherwise lie, but this page is the whole set of things to filter
 * on and a per-host split would only make you visit it twice.
 *
 * Clear is absent rather than disabled when it has nothing to act on.
 */
function LabelFilterPage({
  labels,
  preferences,
  onManage,
}: {
  labels: ReturnType<typeof useWorkspaceLabelProjection>["labels"];
  preferences: Preferences;
  onManage: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const selected = preferences.labelFilter.labels;
  return (
    <>
      {labels.map((label) => (
        <LabelFilterItem
          key={workspaceLabelKey(label.name)}
          name={label.name}
          label={label.name}
          color={label.color}
          selected={selected.includes(workspaceLabelKey(label.name))}
          onToggle={preferences.toggleLabelFilter}
          testID={`sidebar-label-filter-option-${label.name}`}
        />
      ))}
      <LabelFilterItem
        name={SIDEBAR_UNLABELLED_LABEL_KEY}
        label={t("workspaceLabels.unlabelled")}
        color={null}
        selected={selected.includes(SIDEBAR_UNLABELLED_LABEL_KEY)}
        onToggle={preferences.toggleLabelFilter}
        testID="sidebar-label-filter-option-unlabelled"
      />
      {hasActiveSidebarLabelFilter(preferences.labelFilter) ? (
        <>
          <MenuSeparator />
          <MenuItem
            leading={CLEAR_FILTER_ICON}
            closeOnSelect={false}
            onSelect={preferences.clearLabelFilter}
            testID="sidebar-label-filter-clear"
          >
            {t("workspaceLabels.filter.clear")}
          </MenuItem>
        </>
      ) : null}
      <MenuSeparator />
      <MenuItem leading={MANAGE_LABELS_ICON} onSelect={onManage} testID="sidebar-label-manage">
        {t("workspaceLabels.manage.open")}
      </MenuItem>
    </>
  );
}

/**
 * One label: its colour leading, its name, and the engine's own check when it is filtered on.
 *
 * The same row the host filter uses, because it is the same question — one press in, one press
 * out, several at once. Four attempts at giving exclusion a shape in this row are in the branch
 * history; each bought a new awkwardness, because two controls in one 232pt menu row is a lot of
 * machinery for a filter nobody asked to invert.
 */
function LabelFilterItem({
  name,
  label,
  color,
  selected,
  onToggle,
  testID,
}: {
  /** The filter key this row acts on. Empty for Unlabelled — see `SIDEBAR_UNLABELLED_LABEL_KEY`. */
  name: string;
  label: string;
  /** `null` is Unlabelled, the one row with no color to stand for. */
  color: WorkspaceLabelColor | null;
  selected: boolean;
  onToggle: (name: string) => void;
  testID: string;
}): ReactElement {
  const handleSelect = useCallback(() => onToggle(name), [name, onToggle]);
  const leading = useMemo(
    () => (color ? <WorkspaceLabelDot color={color} /> : UNLABELLED_MARK),
    [color],
  );

  return (
    <MenuItem
      selected={selected}
      leading={leading}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={testID}
    >
      {label}
    </MenuItem>
  );
}

type Preferences = ReturnType<typeof useSidebarDisplayPreferences>;

/** One option row: its mark on the left, its label, and a check when it is the chosen one. */
function OptionItem<Value extends string>({
  value,
  icon: Icon,
  label,
  selected,
  closeOnSelect = false,
  onSelect,
  testID,
}: {
  value: Value;
  icon: OptionIcon;
  label: string;
  selected: boolean;
  closeOnSelect?: boolean;
  onSelect: (value: Value) => void;
  testID: string;
}): ReactElement {
  const handleSelect = useCallback(() => onSelect(value), [onSelect, value]);
  const leading = useMemo(
    () => <Icon size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
    [Icon],
  );
  return (
    <MenuItem
      selected={selected}
      leading={leading}
      closeOnSelect={closeOnSelect}
      onSelect={handleSelect}
      testID={testID}
    >
      {label}
    </MenuItem>
  );
}

/** A page of mutually exclusive options — pick one and the menu closes. */
function OptionList<Value extends string>({
  values,
  icons,
  labelKeys,
  labels,
  selectedValue,
  onSelect,
  testIDPrefix,
}: {
  values: readonly Value[];
  icons: Record<Value, OptionIcon>;
  labelKeys: Record<Value, string>;
  /** Ready-made labels that stand in for a translated key. */
  labels?: Partial<Record<Value, string>>;
  selectedValue: Value;
  onSelect: (value: Value) => void;
  testIDPrefix: string;
}): ReactNode {
  const { t } = useTranslation();
  return values.map((value) => (
    <OptionItem
      key={value}
      value={value}
      icon={icons[value]}
      label={labels?.[value] ?? t(labelKeys[value])}
      selected={value === selectedValue}
      onSelect={onSelect}
      testID={`${testIDPrefix}-${value}`}
    />
  ));
}

/**
 * Two groups, split by the separator. Above it, what a row may say about a workspace — each one
 * independent. Below it, the one thing the slot to the right of the title holds, so picking the
 * one already showing empties the slot and gives the width back to the title.
 *
 * CI is the one item above the separator with three answers rather than two, so it opens a page
 * instead of ticking, and it goes last: a row that navigates does not belong in the middle of a
 * column you are running down with your eyes ticking things on and off.
 */
function ShowPage({ preferences }: { preferences: Preferences }): ReactElement {
  const { t } = useTranslation();

  const rowItems = SIDEBAR_ROW_ITEMS;
  return (
    <>
      {rowItems.map((item) => (
        <OptionItem
          key={item}
          value={item}
          icon={ROW_ITEM_ICONS[item]}
          label={t(ROW_ITEM_LABEL_KEYS[item])}
          selected={preferences.rowItems[item]}
          closeOnSelect={false}
          onSelect={preferences.toggleRowItem}
          testID={`sidebar-row-item-${item}`}
        />
      ))}
      <ChecksSubTrigger />
      <MenuSeparator />
      {TRAILING_CHOICES.map((choice) => (
        <OptionItem
          key={choice}
          value={choice}
          icon={TRAILING_ICONS[choice]}
          label={t(TRAILING_LABEL_KEYS[choice])}
          selected={preferences.trailing === choice}
          closeOnSelect={false}
          onSelect={preferences.toggleTrailing}
          testID={`sidebar-workspace-trailing-${choice}`}
        />
      ))}
    </>
  );
}

/**
 * No value on the row, only the chevron. The three answers are all long enough that the value
 * fills the row and stops reading as an answer sitting at the right edge — it turns into a second
 * line of label. The chevron alone says there is a decision in here, and the page says what it is.
 */
function ChecksSubTrigger(): ReactElement {
  const { t } = useTranslation();
  const leading = useMemo(
    () => <ThemedCircleCheck size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
    [],
  );
  return (
    <MenuSubTrigger id="checks" leading={leading} testID="sidebar-display-checks">
      {t("sidebar.display.show.checks")}
    </MenuSubTrigger>
  );
}

/**
 * Every project the sidebar could show, one row each.
 *
 * A workspace belongs to exactly one project, so this is a plain allowlist — the same shape as the
 * host page, and deliberately not the label page's tri-state.
 *
 * Selection reads `resolvedProjectFilters`, not the stored list. A stored key whose project is not
 * currently visible filters nothing, so showing it as checked here would contradict the sidebar.
 */
function ProjectFilterPage({
  projects,
  resolvedProjectFilters,
  preferences,
}: {
  projects: readonly SidebarProjectEntry[];
  resolvedProjectFilters: readonly string[];
  preferences: Preferences;
}): ReactElement {
  const { t } = useTranslation();
  const iconTargets = useMemo(() => resolveSidebarProjectIconTargets(projects), [projects]);
  // Shares TanStack's cache with the sidebar's own call, so this subscribes rather than refetches.
  const iconByProjectViewKey = useProjectIcons({ projects: iconTargets });

  return (
    <>
      <MenuItem
        leading={ALL_PROJECTS_ICON}
        selected={resolvedProjectFilters.length === 0}
        closeOnSelect={false}
        onSelect={preferences.clearProjectFilters}
        testID="sidebar-project-filter-all"
      >
        {t("sidebar.display.projectFilter.all")}
      </MenuItem>
      {projects.map((project) => (
        <ProjectFilterItem
          key={project.viewKey}
          viewKey={project.viewKey}
          label={project.projectName}
          iconDataUri={iconByProjectViewKey.get(project.viewKey) ?? null}
          selected={resolvedProjectFilters.includes(project.viewKey)}
          onToggle={preferences.toggleProjectFilter}
        />
      ))}
    </>
  );
}

function ProjectFilterItem({
  viewKey,
  label,
  iconDataUri,
  selected,
  onToggle,
}: {
  viewKey: string;
  label: string;
  iconDataUri: string | null;
  selected: boolean;
  onToggle: (viewKey: string) => void;
}): ReactElement {
  const handleSelect = useCallback(() => onToggle(viewKey), [viewKey, onToggle]);
  const leading = useMemo(
    () => (
      <ProjectIconView
        iconDataUri={iconDataUri}
        initial={projectIconPlaceholderLabelFromDisplayName(label).charAt(0).toUpperCase()}
        projectViewKey={viewKey}
        size={OPTION_ICON_SIZE}
        textStyle={styles.projectIconText}
      />
    ),
    [iconDataUri, label, viewKey],
  );

  return (
    <MenuItem
      selected={selected}
      leading={leading}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={`sidebar-project-filter-${viewKey}`}
    >
      {label}
    </MenuItem>
  );
}

function HostFilterPage({
  preferences,
  hosts,
}: {
  preferences: Preferences;
  hosts: ReturnType<typeof useHosts>;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      <MenuItem
        leading={ALL_HOSTS_ICON}
        selected={preferences.hostFilters.length === 0}
        closeOnSelect={false}
        onSelect={preferences.clearHostFilters}
        testID="sidebar-host-filter-all"
      >
        {t("sidebar.display.hostFilter.all")}
      </MenuItem>
      {hosts.map((host) => (
        <HostFilterItem
          key={host.serverId}
          serverId={host.serverId}
          label={host.label?.trim() || host.serverId}
          selected={preferences.hostFilters.includes(host.serverId)}
          onToggle={preferences.toggleHostFilter}
        />
      ))}
    </>
  );
}

/** The one option row whose mark is live state rather than an icon. */
function HostFilterItem({
  serverId,
  label,
  selected,
  onToggle,
}: {
  serverId: string;
  label: string;
  selected: boolean;
  onToggle: (serverId: string) => void;
}): ReactElement {
  const handleSelect = useCallback(() => onToggle(serverId), [onToggle, serverId]);
  const leading = useMemo(
    () => (
      <View testID={`sidebar-host-filter-status-${serverId}`}>
        <HostStatusDot serverId={serverId} />
      </View>
    ),
    [serverId],
  );

  return (
    <MenuItem
      selected={selected}
      closeOnSelect={false}
      leading={leading}
      onSelect={handleSelect}
      testID={`sidebar-host-filter-${serverId}`}
    >
      {label}
    </MenuItem>
  );
}

const styles = StyleSheet.create({
  // The icon sits in a 14pt menu slot, so the fallback initial is sized down to match rather
  // than reusing the sidebar row's 16pt figure.
  projectIconText: {
    fontSize: 8,
  },
});
