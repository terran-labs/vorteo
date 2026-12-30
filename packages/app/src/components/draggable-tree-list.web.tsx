import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEventHandler,
  type ReactElement,
} from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  getClientRect,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type ClientRect,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
  type KeyboardCoordinateGetter,
  type KeyboardSensorProps,
  type SensorInstance,
} from "@dnd-kit/core";
import { getEventCoordinates, isKeyboardEvent } from "@dnd-kit/utilities";
import { LiftedDragCard } from "./drag-reorder/wobble-overlay";
import { useDampedDragScroll } from "./drag-reorder/use-damped-drag-scroll.web";
import { getDragActivationConstraints } from "./drag-reorder";
import { SIDEBAR_ROW_INSET } from "./sidebar/indent";
import { useShallowStableRecord, useStableListenerRecord } from "./drag-reorder/stable-records";
import type {
  DraggableListDropTarget,
  DraggableListProps,
  DraggableListTreeDrop,
  DraggableRenderItemInfo,
  DraggableTreePlacement,
} from "./draggable-list.types";

const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });
const DND_MODIFIERS = [restrictToVerticalAxis];
const DRAG_ACTIVATION_CONFIG = {
  movementDistance: 6,
  touchHoldDelayMs: 180,
  touchHoldTolerance: 8,
};
const containerStyle: CSSProperties = { position: "relative" };
const KEYBOARD_END_CODES = new Set(["Space", "Enter", "Tab"]);
const KEYBOARD_CANCEL_CODES = new Set(["Escape"]);

/**
 * dnd-kit's KeyboardSensor attaches its keydown listener on a timer after pickup. Chrome can
 * dispatch a queued key before that timer fires, so an arrow pressed right after Space was lost
 * and the move showed no line. This sensor listens at once and skips only the activating key.
 * It reuses dnd-kit's activator; the list's coordinate getter owns scrolling and positions.
 */
class ImmediateKeyboardSensor implements SensorInstance {
  static activators = KeyboardSensor.activators;
  autoScrollEnabled = false;
  private reference: { x: number; y: number } | null = null;
  private readonly document: Document;
  private readonly window: Window;

  constructor(private readonly props: KeyboardSensorProps) {
    const target = props.event.target as Node | null;
    this.document = target?.ownerDocument ?? document;
    this.window = this.document.defaultView ?? window;
    props.activeNode.node.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    props.onStart({ x: 0, y: 0 });
    this.document.addEventListener("keydown", this.handleKeyDown);
    this.window.addEventListener("resize", this.handleCancel);
    this.document.addEventListener("visibilitychange", this.handleCancel);
  }

  private readonly handleKeyDown = (event: KeyboardEvent) => {
    if (event === this.props.event) return;
    if (KEYBOARD_END_CODES.has(event.code)) {
      event.preventDefault();
      this.detach();
      this.props.onEnd();
      return;
    }
    if (KEYBOARD_CANCEL_CODES.has(event.code)) {
      this.handleCancel(event);
      return;
    }
    const { active, context, options } = this.props;
    const { collisionRect } = context.current;
    const current = collisionRect
      ? { x: collisionRect.left, y: collisionRect.top }
      : { x: 0, y: 0 };
    this.reference ??= current;
    const next = options.coordinateGetter?.(event, {
      active,
      context: context.current,
      currentCoordinates: current,
    });
    if (!next) return;
    event.preventDefault();
    this.props.onMove({ x: next.x - this.reference.x, y: next.y - this.reference.y });
  };

  private readonly handleCancel = (event: Event) => {
    event.preventDefault();
    this.detach();
    this.props.onCancel();
  };

  private detach() {
    this.document.removeEventListener("keydown", this.handleKeyDown);
    this.window.removeEventListener("resize", this.handleCancel);
    this.document.removeEventListener("visibilitychange", this.handleCancel);
  }
}
const LINE_THICKNESS = 2;

type TreeIndicator =
  | { kind: "line"; top: number; left: number }
  | { kind: "into"; top: number; left: number; height: number };

interface TreeGesture<P> {
  activeKey: string;
  keyboardKey: string | null;
  startX: number;
  activeDepth: number;
  startTop: number;
  /** Where the held row stood once the drag had started, for dnd-kit to go on using. */
  heldRect: ClientRect | null;
  pointerX: number;
  pointerY: number;
  placement: P | null;
  overExternal: boolean;
  frame: number | null;
}

interface PointerTarget {
  overKey: string;
  overFraction: number;
  outside: boolean;
}

function sameIndicator(left: TreeIndicator | null, right: TreeIndicator | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.kind === "line" && right.kind === "line") {
    return left.top === right.top && left.left === right.left;
  }
  if (left.kind === "into" && right.kind === "into") {
    return left.top === right.top && left.left === right.left && left.height === right.height;
  }
  return false;
}

/** Where an element is laid out on the page, whatever is scrolled and however a row is dragged. */
function layoutTop(node: HTMLElement): number {
  let top = 0;
  let at: Element | null = node;
  while (at instanceof HTMLElement) {
    top += at.offsetTop;
    at = at.offsetParent;
  }
  return top;
}

/** dnd-kit's own measure for a dragged row: where it stands without its drag transform. */
function measureRow(node: HTMLElement): ClientRect {
  return getClientRect(node, { ignoreTransform: true });
}

/** The listed row under `y`, treating the dragged row's empty slot as its own. */
function locatePointer(input: {
  y: number;
  keys: readonly string[];
  activeKey: string;
  nodes: ReadonlyMap<string, HTMLElement>;
  container: HTMLElement;
  edgeBuffer: number;
}): PointerTarget {
  const { y, keys, activeKey, nodes, container, edgeBuffer } = input;
  const activeNode = nodes.get(activeKey);
  const containerTop = container.getBoundingClientRect().top;
  const slotTop = containerTop + (activeNode?.offsetTop ?? 0);
  const slotBottom = slotTop + (activeNode?.offsetHeight ?? 0);
  if (y >= slotTop && y < slotBottom)
    return { overKey: activeKey, overFraction: 0.5, outside: false };
  const rows = keys.flatMap((key) => {
    const node = key === activeKey ? undefined : nodes.get(key);
    return node ? [{ key, rect: node.getBoundingClientRect() }] : [];
  });
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return { overKey: activeKey, overFraction: 0.5, outside: false };
  for (const row of rows) {
    if (y >= row.rect.top && y < row.rect.bottom) {
      return {
        overKey: row.key,
        overFraction: (y - row.rect.top) / row.rect.height,
        outside: false,
      };
    }
  }
  const topEdge = Math.min(first.rect.top, slotTop);
  if (y < topEdge)
    return { overKey: first.key, overFraction: 0, outside: y < topEdge - edgeBuffer };
  const bottomEdge = Math.max(last.rect.bottom, slotBottom);
  if (y >= bottomEdge) {
    return { overKey: last.key, overFraction: 1, outside: y >= bottomEdge + edgeBuffer };
  }
  const nearest = rows.reduce((best, row) => {
    const distance = Math.min(Math.abs(y - row.rect.top), Math.abs(y - row.rect.bottom));
    const bestDistance = Math.min(Math.abs(y - best.rect.top), Math.abs(y - best.rect.bottom));
    return distance < bestDistance ? row : best;
  });
  return { overKey: nearest.key, overFraction: y < nearest.rect.top ? 0 : 1, outside: false };
}

function indicatorFor<P extends DraggableTreePlacement>(input: {
  placement: P;
  keys: readonly string[];
  activeKey: string;
  nodes: ReadonlyMap<string, HTMLElement>;
  container: HTMLElement;
  indentUnit: number;
  baseInset: number;
}): TreeIndicator | null {
  const { placement, nodes, container } = input;
  const containerTop = container.getBoundingClientRect().top;
  if (placement.mode === "into") {
    const node = placement.container === null ? undefined : nodes.get(placement.container);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    const targetDepth = Math.max(0, placement.depth - 1);
    const baseMargin = Math.max(0, input.baseInset - SIDEBAR_ROW_INSET);
    return {
      kind: "into",
      top: rect.top - containerTop,
      left: baseMargin + targetDepth * input.indentUnit,
      height: rect.height,
    };
  }
  const left = input.baseInset + placement.depth * input.indentUnit;
  const below = placement.lineBeforeKey === null ? undefined : nodes.get(placement.lineBeforeKey);
  if (below) return { kind: "line", top: below.offsetTop, left };
  const bottoms = input.keys.flatMap((key) => {
    const node = nodes.get(key);
    return node ? [node.offsetTop + node.offsetHeight] : [];
  });
  return { kind: "line", top: Math.max(0, ...bottoms), left };
}

interface TreeItemProps<T> {
  id: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  isActive: boolean;
  useDragHandle: boolean;
  liftCard: boolean;
  layoutShift: number;
  registerNode: (key: string, node: HTMLElement | null) => void;
}

function TreeItemInner<T>({
  id,
  item,
  index,
  renderItem,
  isActive,
  useDragHandle,
  liftCard,
  layoutShift,
  registerNode,
}: TreeItemProps<T>) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform } = useDraggable({
    id,
  });
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node);
      setActivatorNodeRef(node);
      registerNode(id, node);
    },
    [setNodeRef, setActivatorNodeRef, registerNode, id],
  );
  // Rows above may fold or open during the drag; the shift keeps this row under the pointer.
  const y = isActive && transform ? transform.y + layoutShift : 0;
  const style = useMemo<CSSProperties>(
    () => ({
      transform: isActive ? `translate3d(0, ${y}px, 0) scale(1.02)` : undefined,
      opacity: isActive ? 0.9 : 1,
      zIndex: isActive ? 1000 : 1,
      position: "relative",
    }),
    [isActive, y],
  );
  const stableAttributes = useShallowStableRecord(attributes as unknown as Record<string, unknown>);
  const stableListeners = useStableListenerRecord(
    listeners as unknown as Record<string, unknown> | undefined,
  );
  const dragHandleProps = useMemo(
    () =>
      useDragHandle
        ? {
            attributes: stableAttributes,
            listeners: stableListeners,
          }
        : undefined,
    [stableAttributes, stableListeners, useDragHandle],
  );
  const handleKeyDown = useCallback<KeyboardEventHandler<HTMLDivElement>>(
    (event) => listeners?.onKeyDown?.(event),
    [listeners],
  );
  // The row owns pointer activation; the wrapper is the keyboard handle and focus return target.
  const wrapperProps = useDragHandle
    ? { ref, ...attributes, onKeyDown: handleKeyDown }
    : { ref, ...attributes, ...listeners };
  const row = renderItem({ item, index, drag: noop, isActive, dragHandleProps });
  return (
    <div {...wrapperProps} style={style} data-row-key={id}>
      {liftCard ? <LiftedDragCard active={isActive}>{row}</LiftedDragCard> : row}
    </div>
  );
}

function noop() {}

const TreeItem = memo(TreeItemInner) as typeof TreeItemInner;

function ExternalDropTarget({ id, element }: DraggableListDropTarget) {
  const { setNodeRef } = useDroppable({ id });
  useLayoutEffect(() => {
    setNodeRef(element);
    return () => setNodeRef(null);
  }, [element, setNodeRef]);
  return null;
}

function TreeDropIndicator({
  indicator,
  clampTop,
}: {
  indicator: TreeIndicator;
  clampTop: boolean;
}) {
  if (indicator.kind === "into") {
    return (
      <View
        pointerEvents="none"
        style={[
          styles.into,
          { top: indicator.top, left: indicator.left, height: indicator.height },
        ]}
        testID="draggable-tree-into"
      />
    );
  }
  const rawTop = indicator.top - LINE_THICKNESS / 2;
  return (
    <View
      pointerEvents="none"
      style={[styles.line, { top: clampTop ? Math.max(0, rawTop) : rawTop, left: indicator.left }]}
      testID="draggable-tree-line"
    />
  );
}

/**
 * Web drop-by-position list. Rows stay where they are during a drag; the pointer chooses a
 * position through `treeDrop.resolve`, shown as an insertion line at the projected depth or a
 * highlighted container, and the owner performs the move.
 */
export function DraggableTreeList<T, P extends DraggableTreePlacement>({
  treeDrop,
  externalDrop,
  data,
  keyExtractor,
  renderItem,
  containerStyle: outerStyle,
  testID,
  ListFooterComponent,
  ListHeaderComponent,
  ListEmptyComponent,
  useDragHandle = false,
  touchActivation = "hold",
  pickup: pickupSetting,
  onDragBegin,
}: DraggableListProps<T, P> & { treeDrop: DraggableListTreeDrop<T, P> }) {
  const pickup = pickupSetting ?? "atOnce";
  const liftCard = pickup === "pressAndHold";
  const { start: startDampedScroll, stop: stopDampedScroll } = useDampedDragScroll(pickup);
  const activation = getDragActivationConstraints(touchActivation === "hold", {
    ...DRAG_ACTIVATION_CONFIG,
    pickup: pickupSetting,
  });
  const keys = useMemo(
    () => data.map((item, index) => keyExtractor(item, index)),
    [data, keyExtractor],
  );
  const latest = useRef({ data, keys, treeDrop, externalDrop });
  // Written after drawing, so the React Compiler keeps the sensors and with them every still row.
  useLayoutEffect(() => {
    latest.current = { data, keys, treeDrop, externalDrop };
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const gestureRef = useRef<TreeGesture<P> | null>(null);
  const listenerRef = useRef<(() => void) | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [indicator, setIndicator] = useState<TreeIndicator | null>(null);
  const [layoutShift, setLayoutShift] = useState(0);

  const registerNode = useCallback((key: string, node: HTMLElement | null) => {
    if (node) nodes.current.set(key, node);
    else nodes.current.delete(key);
  }, []);

  const itemFor = useCallback((key: string): T | undefined => {
    const index = latest.current.keys.indexOf(key);
    return index < 0 ? undefined : latest.current.data[index];
  }, []);

  const update = useCallback(() => {
    const gesture = gestureRef.current;
    const container = containerRef.current;
    if (!gesture || !container) return;
    gesture.frame = null;
    const { treeDrop: drop, keys: currentKeys } = latest.current;
    const target = locatePointer({
      y: gesture.pointerY,
      keys: currentKeys,
      activeKey: gesture.activeKey,
      nodes: nodes.current,
      container,
      edgeBuffer: drop.edgeBuffer ?? 0,
    });
    const left = container.getBoundingClientRect().left;
    const rowContentStartX = left + drop.baseInset;
    const placement =
      target.outside && drop.outside === "cancel"
        ? null
        : drop.resolve({
            activeKey: gesture.activeKey,
            overKey: target.overKey,
            overFraction: target.overFraction,
            pointerX:
              rowContentStartX +
              gesture.activeDepth * drop.indentUnit +
              (gesture.pointerX - gesture.startX),
            rowContentStartX,
            previousDepth: gesture.placement?.depth ?? null,
          });
    gesture.placement = placement;
    drop.onOver?.(gesture.overExternal ? null : placement);
    const next =
      placement && !gesture.overExternal
        ? indicatorFor({
            placement,
            keys: currentKeys,
            activeKey: gesture.activeKey,
            nodes: nodes.current,
            container,
            indentUnit: drop.indentUnit,
            baseInset: drop.baseInset,
          })
        : null;
    setIndicator((current) => (sameIndicator(current, next) ? current : next));
  }, []);

  // A drag by keyboard goes from row to row: only an arrow key gives it another place.
  const schedule = useCallback(() => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.keyboardKey !== null || gesture.frame !== null) return;
    gesture.frame = requestAnimationFrame(update);
  }, [update]);

  const finish = useCallback(() => {
    stopDampedScroll();
    const gesture = gestureRef.current;
    if (gesture?.frame != null) cancelAnimationFrame(gesture.frame);
    listenerRef.current?.();
    listenerRef.current = null;
    gestureRef.current = null;
    setActiveId(null);
    setIndicator(null);
    setLayoutShift(0);
    latest.current.externalDrop?.onTargetChange(null);
    latest.current.treeDrop.onDragEnd();
  }, [stopDampedScroll]);

  useEffect(() => () => listenerRef.current?.(), []);

  // Rows that fold, open or change places above the dragged one move it, and so does a notice or a
  // section that appears above the list.
  const followLayout = useCallback(() => {
    const gesture = gestureRef.current;
    const node = gesture ? nodes.current.get(gesture.activeKey) : undefined;
    if (!gesture || !node) return;
    setLayoutShift(gesture.startTop - layoutTop(node));
    schedule();
  }, [schedule]);

  // Other rows first, before paint: a row that passes the dragged one leaves the height as it was.
  useLayoutEffect(followLayout, [followLayout, keys]);

  // A row that grows or shrinks changes the list's height alone, and what stands above the list
  // changes the height of something around it.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (activeId === null || !container || typeof ResizeObserver === "undefined") return;
    const started = gestureRef.current;
    const held = nodes.current.get(activeId);
    if (started && held) started.heldRect = measureRow(held);
    const observer = new ResizeObserver(followLayout);
    for (let around: Element | null = container; around; around = around.parentElement) {
      observer.observe(around);
    }
    return () => observer.disconnect();
  }, [activeId, followLayout]);

  // A list that scrolls under a still pointer brings another row to it.
  useEffect(() => {
    if (activeId === null) return;
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", schedule, { capture: true });
  }, [activeId, schedule]);

  const onDragStart = useCallback(
    (event: DragStartEvent) => {
      const activeKey = String(event.active.id);
      const item = itemFor(activeKey);
      const keyboard = isKeyboardEvent(event.activatorEvent);
      const held = nodes.current.get(activeKey);
      const rect = held?.getBoundingClientRect();
      const start =
        keyboard && rect
          ? { x: rect.left, y: rect.top + rect.height / 2 }
          : getEventCoordinates(event.activatorEvent);
      if (item === undefined || !start) return;
      const gesture: TreeGesture<P> = {
        activeKey,
        keyboardKey: keyboard ? activeKey : null,
        startX: start.x,
        activeDepth: latest.current.treeDrop.depthOf(item),
        startTop: held ? layoutTop(held) : 0,
        heldRect: null,
        pointerX: start.x,
        pointerY: start.y,
        placement: null,
        overExternal: false,
        frame: null,
      };
      gestureRef.current = gesture;
      const trackPosition = ({ x, y }: { x: number; y: number }) => {
        if (gesture.keyboardKey !== null) return;
        gesture.pointerX = x;
        gesture.pointerY = y;
        schedule();
      };
      if (liftCard) {
        startDampedScroll(event, { onScrolled: schedule, onPointerMove: trackPosition });
      } else {
        const track = (pointer: PointerEvent) =>
          trackPosition({ x: pointer.clientX, y: pointer.clientY });
        window.addEventListener("pointermove", track);
        listenerRef.current = () => window.removeEventListener("pointermove", track);
      }
      setActiveId(activeKey);
      latest.current.treeDrop.onDragStart(activeKey);
      onDragBegin?.();
    },
    [itemFor, liftCard, onDragBegin, schedule, startDampedScroll],
  );

  const keyboardCoordinates = useCallback<KeyboardCoordinateGetter>(
    (event, { currentCoordinates }) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.keyboardKey === null) return;
      if (event.code !== "ArrowDown" && event.code !== "ArrowUp") return;
      event.preventDefault();
      const direction = event.code === "ArrowDown" ? 1 : -1;
      const currentKeys = latest.current.keys;
      const nextKey = currentKeys[currentKeys.indexOf(gesture.keyboardKey) + direction];
      const node = nextKey === undefined ? undefined : nodes.current.get(nextKey);
      const container = containerRef.current;
      if (!node || nextKey === undefined || !container) return;
      node.scrollIntoView({ block: "nearest", inline: "nearest" });
      // Use layout offsets so returning to the active row ignores its drag transform.
      const top = container.getBoundingClientRect().top + node.offsetTop;
      // Arrow moves reorder before/after a row, outside its pointer-only "into" zone.
      const fraction = direction > 0 ? 0.875 : 0.125;
      const nextY = top + node.offsetHeight * fraction;
      const deltaY = nextY - gesture.pointerY;
      gesture.keyboardKey = nextKey;
      gesture.pointerY = nextY;
      update();
      return { x: currentCoordinates.x, y: currentCoordinates.y + deltaY };
    },
    [update],
  );

  // dnd-kit measures the held row again when rows come or go and takes the difference off its
  // transform. `layoutShift` already does that, so dnd-kit keeps the row's place from the start.
  const measuring = useMemo(
    () => ({
      draggable: {
        measure: (node: HTMLElement) => gestureRef.current?.heldRect ?? measureRow(node),
      },
    }),
    [],
  );
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: activation.mouse }),
    useSensor(TouchSensor, { activationConstraint: activation.touch }),
    useSensor(ImmediateKeyboardSensor, { coordinateGetter: keyboardCoordinates }),
  );
  const externalIds = useMemo(
    () => new Set(externalDrop?.targets.map((target) => target.id)),
    [externalDrop?.targets],
  );
  // Only external targets, such as other projects' headers, collide; rows resolve by position.
  const collisionDetection = useCallback<CollisionDetection>(
    (args) =>
      pointerWithin({
        ...args,
        droppableContainers: args.droppableContainers.filter((target) =>
          externalIds.has(String(target.id)),
        ),
      }),
    [externalIds],
  );

  const onDragOver = useCallback(
    (event: DragOverEvent) => {
      const gesture = gestureRef.current;
      const id = event.over ? String(event.over.id) : null;
      const external = id !== null && externalIds.has(id) ? id : null;
      if (gesture) gesture.overExternal = external !== null;
      latest.current.externalDrop?.onTargetChange(external, itemFor(String(event.active.id)));
      schedule();
    },
    [externalIds, itemFor, schedule],
  );

  const onDragEnd = useCallback(
    (event: DragEndEvent) => {
      const gesture = gestureRef.current;
      if (gesture?.frame != null) cancelAnimationFrame(gesture.frame);
      if (gesture?.keyboardKey === null) update();
      const overId = event.over ? String(event.over.id) : null;
      const item = itemFor(String(event.active.id));
      const { externalDrop: external, treeDrop: drop } = latest.current;
      if (external && overId !== null && externalIds.has(overId) && item !== undefined) {
        external.onDrop(item, overId);
      } else if (gesture?.placement) {
        drop.onDrop(gesture.activeKey, gesture.placement);
      }
      finish();
    },
    [externalIds, finish, itemFor, update],
  );

  return (
    <View style={[styles.wrapper, outerStyle]}>
      {ListHeaderComponent}
      {data.length === 0 && ListEmptyComponent}
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        modifiers={DND_MODIFIERS}
        measuring={measuring}
        autoScroll={!liftCard}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragCancel={finish}
        onDragEnd={onDragEnd}
      >
        {externalDrop?.targets.map((target) => (
          <ExternalDropTarget key={target.id} {...target} />
        ))}
        <div ref={containerRef} style={containerStyle} data-testid={testID}>
          {data.map((item, index) => {
            const id = keys[index]!;
            return (
              <TreeItem
                key={id}
                id={id}
                item={item}
                index={index}
                renderItem={renderItem}
                isActive={activeId === id}
                useDragHandle={useDragHandle}
                liftCard={liftCard}
                layoutShift={activeId === id ? layoutShift : 0}
                registerNode={registerNode}
              />
            );
          })}
          {indicator ? (
            <TreeDropIndicator indicator={indicator} clampTop={Boolean(treeDrop.edgeBuffer)} />
          ) : null}
        </div>
      </DndContext>
      {ListFooterComponent}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  wrapper: { position: "relative" },
  line: {
    position: "absolute",
    right: theme.spacing[1],
    height: LINE_THICKNESS,
    borderRadius: LINE_THICKNESS,
    backgroundColor: theme.colors.accent,
    zIndex: 1001,
  },
  into: {
    position: "absolute",
    left: 0,
    right: 0,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.accentSubtle,
    zIndex: 0,
  },
}));
