import { isIOSWebKit } from "./environment.js";
import type { Layout } from "./layouts/types.js";
import type { ItemResize, ItemsRange } from "./types.js";
import { abs, max, min, NULL } from "./utils.js";

const MAX_INT_32 = 0x7fffffff;
// Subpixel scroll offsets and rounding leave the end a fraction of a pixel away.
const AT_END_TOLERANCE = 2;

const SCROLL_IDLE = 0;
const SCROLL_DOWN = 1;
const SCROLL_UP = 2;
type ScrollDirection =
  typeof SCROLL_IDLE | typeof SCROLL_DOWN | typeof SCROLL_UP;

const SCROLL_BY_NATIVE = 0;
const SCROLL_BY_MANUAL_SCROLL = 1;
const SCROLL_BY_SHIFT = 2;
type ScrollMode =
  | typeof SCROLL_BY_NATIVE
  | typeof SCROLL_BY_MANUAL_SCROLL
  | typeof SCROLL_BY_SHIFT;

/** @internal */
export const ACTION_SCROLL = 1;
/** @internal */
export const ACTION_SCROLL_END = 2;
/** @internal */
export const ACTION_ITEM_RESIZE = 3;
/** @internal */
export const ACTION_VIEWPORT_RESIZE = 4;
/** @internal */
export const ACTION_ITEMS_LENGTH_CHANGE = 5;
/** @internal */
export const ACTION_RELAYOUT = 6;
/** @internal */
export const ACTION_START_OFFSET_CHANGE = 7;
/** @internal */
export const ACTION_MANUAL_SCROLL = 8;
/** @internal */
export const ACTION_BEFORE_MANUAL_SMOOTH_SCROLL = 9;
/** @internal */
export const ACTION_FOLLOW_END_CHANGE = 10;
/** @internal */
export const ACTION_FOLLOW_END_THRESHOLD_CHANGE = 11;
/** @internal */
export const ACTION_RELEASE_END = 12;

type Actions =
  | [type: typeof ACTION_SCROLL, offset: number, startOffset?: number]
  | [type: typeof ACTION_SCROLL_END, dummy?: void]
  | [
      type: typeof ACTION_ITEM_RESIZE,
      resizes: readonly ItemResize[],
      isReindex?: boolean,
    ]
  | [type: typeof ACTION_VIEWPORT_RESIZE, size: number]
  | [
      type: typeof ACTION_ITEMS_LENGTH_CHANGE,
      length: number,
      isShift?: boolean | undefined,
    ]
  | [type: typeof ACTION_RELAYOUT, jump: number]
  | [type: typeof ACTION_START_OFFSET_CHANGE, offset: number]
  | [type: typeof ACTION_MANUAL_SCROLL, dummy?: void]
  | [type: typeof ACTION_BEFORE_MANUAL_SMOOTH_SCROLL, offset: number]
  | [type: typeof ACTION_FOLLOW_END_CHANGE, followEnd: boolean]
  | [type: typeof ACTION_FOLLOW_END_THRESHOLD_CHANGE, threshold: number]
  | [type: typeof ACTION_RELEASE_END, dummy?: void];

/** @internal */
export const UPDATE_VIRTUAL_STATE = 0b0001;
/** @internal */
export const UPDATE_SIZE_EVENT = 0b0010;
/** @internal */
export const UPDATE_SCROLL_EVENT = 0b0100;
/** @internal */
export const UPDATE_SCROLL_END_EVENT = 0b1000;

/**
 * @internal
 */
export const getScrollSize = (store: VirtualStore): number => {
  return max(store.$getTotalSize(), store.$getViewportSize());
};

/**
 * @internal
 */
export const relayout = <A, B>(
  store: VirtualStore,
  layout: {
    $relayout(a: A, b?: B): boolean;
    $getItemOffset(index: number): number;
  },
  a: A,
  b?: B,
): void => {
  const anchorIndex = store._getAnchorIndex();
  const anchorOffset = layout.$getItemOffset(anchorIndex);
  if (layout.$relayout(a, b)) {
    store.$update(
      ACTION_RELAYOUT,
      layout.$getItemOffset(anchorIndex) - anchorOffset,
    );
  }
};

type Subscriber = (sync?: boolean) => void;

/** @internal */
export type StateVersion =
  number & {}; /* hack for typescript to pretend as not falsy */

/**
 * @internal
 */
export type VirtualStore = {
  $dispose(): void;
  $getStateVersion(): StateVersion;
  $getRange(bufferSize?: number): ItemsRange;
  _getAnchorIndex(): number;
  $getItemOffset(index: number): number;
  $getScrollOffset(): number;
  $isScrolling(): boolean;
  $isFollowingEnd(): boolean;
  $isAtEnd(): boolean;
  $getViewportSize(): number;
  $getStartSpacerSize(): number;
  $getTotalSize(): number;
  _flushJump(): [number, boolean];
  $subscribe(target: number, cb: Subscriber): () => void;
  $update(...action: Actions): void;
};

/**
 * @internal
 */
export const createVirtualStore = (
  {
    $getRange: getRange,
    $findIndex: findIndex,
    $getItemOffset: getItemOffset,
    $getItemSize: getItemSize,
    $setItemSizes: setItemSizes,
    $getTotalSize: getTotalSize,
    $getLength: getLength,
    $setLength: setLength,
    $isEstimating: isEstimating,
  }: Layout,
  ssrCount: number = 0,
  getAnchorInset?: () => number,
): VirtualStore => {
  let isSSR = !!ssrCount;
  let stateVersion: StateVersion = 1;
  let viewportSize = 0;
  let startSpacerSize = 0;
  let scrollOffset = 0;
  let jump = 0;
  let pendingJump = 0;
  let _flushedJump = 0;
  let _scrollDirection: ScrollDirection = SCROLL_IDLE;
  let _scrollMode: ScrollMode = SCROLL_BY_NATIVE;
  let _frozenRange: ItemsRange | null = NULL;
  let _prevRange: ItemsRange = [0, isSSR ? max(ssrCount - 1, 0) : -1];
  let _isViewportMeasured = false;
  let _followEnd = false;
  let _followEndThreshold = 0;
  // Whether the viewport is at the end of the items, kept whether or not followEnd is on, so turning
  // it on never has to measure (a jump waiting for its scroll event would read as short of the end).
  let _atEnd = false;
  // Set by releaseEnd until the person's next scroll: the viewport can still sit at the end.
  let _released = false;

  const subscribers = new Set<[number, Subscriber]>();
  const getRelativeScrollOffset = () => scrollOffset - startSpacerSize;
  const getVisibleOffset = () => getRelativeScrollOffset() + pendingJump + jump;
  const isFollowingEnd = () => _followEnd && _atEnd;
  // A flushed jump has moved scrollTop already, though scrollOffset waits for its scroll event.
  const getDistanceFromEnd = () =>
    getTotalSize() - getVisibleOffset() - _flushedJump - viewportSize;
  // Read before an update. Content that fits the viewport is at its end without ever scrolling.
  const readAtEnd = (): boolean =>
    (_atEnd =
      _atEnd || (!_released && getDistanceFromEnd() <= AT_END_TOLERANCE));

  const shouldKeep = (
    index: number,
    start: number,
    rounding: number,
  ): boolean => {
    const itemOffset = getItemOffset(index);
    const itemSize = getItemSize(index);
    return _scrollDirection !== SCROLL_DOWN && _scrollMode === SCROLL_BY_NATIVE
      ? // https://github.com/inokawa/virtua/issues/385
        // https://github.com/inokawa/virtua/discussions/865
        // https://github.com/inokawa/virtua/issues/893
        // Use "<=" instead of "<" here so the item whose bottom rests exactly on the viewport top (the row directly above an item anchored to the top) is compensated too.
        itemOffset + itemSize <= start + rounding
      : // https://github.com/inokawa/virtua/pull/868
        itemOffset < start &&
          itemOffset + itemSize < getVisibleOffset() + viewportSize;
  };

  const applyJump = (j: number) => {
    if (j) {
      if (
        // In iOS WebKit browsers, updating scroll position will stop scrolling so it have to be deferred during scrolling.
        (isIOSWebKit() && _scrollDirection !== SCROLL_IDLE) ||
        // Before imperative smooth scrolling, we measure all items which may be visible during scrolling.
        // However, especially in Firefox, there are rare cases where items resize while scrolling, which can stop smooth scrolling.
        (_frozenRange && _scrollMode === SCROLL_BY_MANUAL_SCROLL)
      ) {
        pendingJump += j;
      } else {
        jump += j;
      }
    }
  };

  // After an update: while following, aim at the end itself (content that still fits the viewport
  // needs no jump); otherwise growth may have moved the end away.
  const settleEnd = (wasAtEnd: boolean) => {
    if (_followEnd && wasAtEnd) {
      applyJump(max(0, getDistanceFromEnd()));
    } else {
      _atEnd = wasAtEnd && getDistanceFromEnd() <= AT_END_TOLERANCE;
    }
  };

  const getAnchorIndex = (isReindex?: boolean): number => {
    const length = getLength();
    if (_scrollMode === SCROLL_BY_SHIFT) {
      // Keep distance from end during shifting
      return length;
    }
    if (isReindex) {
      return 0;
    }
    if (_frozenRange && _scrollMode === SCROLL_BY_MANUAL_SCROLL) {
      // https://github.com/inokawa/virtua/issues/380
      // https://github.com/inokawa/virtua/issues/590
      // https://github.com/inokawa/virtua/issues/758
      // The range may exceed the length decreased after it was frozen
      return min(_frozenRange[0], length);
    }
    // Otherwise we should maintain visible position

    // The anchor is the first item not to keep
    // A sticky header hides rows without changing the bottom edge or the render range.
    const inset = getAnchorInset?.() ?? 0;
    // Scroll offsets can round to an integer even when row heights are fractional.
    const rounding = inset > 0 ? 0.5 : 0;
    const start = getVisibleOffset() + inset;
    let anchorIndex = findIndex(start);
    // Before the item at the start of the viewport, only the empty items at the start may not be kept
    while (anchorIndex > 0 && !shouldKeep(anchorIndex - 1, start, rounding)) {
      anchorIndex--;
    }
    // From the item at the start of the viewport, the items starting above the viewport may be kept, which can be several in masonry as they are in different lanes
    while (anchorIndex < length && shouldKeep(anchorIndex, start, rounding)) {
      anchorIndex++;
    }
    return anchorIndex;
  };

  return {
    $dispose: () => {
      subscribers.clear();
    },
    $getStateVersion: () => stateVersion,
    $getRange: (bufferSize = 200) => {
      let startIndex: number;
      let endIndex: number;
      // Return range for SSR, or return [0, -1] to render nothing, until the scroll offset and viewport size are determined.
      // https://github.com/inokawa/virtua/pull/264
      // https://github.com/inokawa/virtua/issues/415
      // https://github.com/inokawa/virtua/pull/818
      if (!_isViewportMeasured || isSSR || _flushedJump) {
        // Return previous range for consistent render until next scroll event comes in.
        [startIndex, endIndex] = _prevRange;
      } else {
        let startOffset = getVisibleOffset();
        let endOffset = startOffset + viewportSize;

        // For faster initial render pass, returns without buffer if measurement seems to be in progress.
        if (!isEstimating()) {
          bufferSize = max(0, bufferSize);

          if (_scrollDirection !== SCROLL_DOWN) {
            startOffset -= bufferSize;
          }
          if (_scrollDirection !== SCROLL_UP) {
            endOffset += bufferSize;
          }
        }

        [startIndex, endIndex] = _prevRange =
          !_frozenRange && (endOffset <= 0 || startOffset >= getTotalSize())
            ? [0, -1]
            : getRange(max(0, startOffset), max(0, endOffset));
        if (_frozenRange) {
          startIndex = min(startIndex, _frozenRange[0]);
          endIndex = max(endIndex, _frozenRange[1]);
        }
      }

      // The range is cut to the items, which the previous or frozen range may exceed after they decreased, and which makes it empty if there are none
      // https://github.com/inokawa/virtua/issues/597
      return [startIndex, min(endIndex, getLength() - 1)];
    },
    _getAnchorIndex: getAnchorIndex,
    $getItemOffset: (index) => {
      return getItemOffset(index) - pendingJump;
    },
    $getScrollOffset: () => scrollOffset,
    $isScrolling: () => _scrollDirection !== SCROLL_IDLE,
    $isFollowingEnd: isFollowingEnd,
    $isAtEnd: () => _atEnd,
    $getViewportSize: () => viewportSize,
    $getStartSpacerSize: () => startSpacerSize,
    $getTotalSize: getTotalSize,
    _flushJump: () => {
      _flushedJump = jump;
      jump = 0;
      return [_flushedJump, _scrollMode === SCROLL_BY_SHIFT];
    },
    $subscribe: (target, cb) => {
      const sub: [number, Subscriber] = [target, cb];
      subscribers.add(sub);
      return () => {
        subscribers.delete(sub);
      };
    },
    $update: (type, payload, payload2?): void => {
      let shouldSync: boolean | undefined;
      let mutated = 0;

      switch (type) {
        case ACTION_SCROLL: {
          if (payload2 != NULL) {
            startSpacerSize = payload2;
          }
          if (payload === scrollOffset && _scrollMode === SCROLL_BY_NATIVE) {
            // Ignore scroll events from different direction
            break;
          }

          const delta = payload - scrollOffset;
          const distance = abs(delta);

          // Scroll event after jump compensation is not reliable because it may result in the opposite direction.
          // The delta of artificial scroll may not be equal with the jump because it may be batched with other scrolls.
          // And at least in latest Chrome/Firefox/Safari in 2023, setting value to scrollTop/scrollLeft can lose subpixel because its integer (sometimes float probably depending on dpr).
          const flushedJump = _flushedJump;
          const isJustJumped = flushedJump && distance < abs(flushedJump) + 1;
          _flushedJump = 0;

          // Scroll events are dispatched enough so it's ok to skip some of them.
          if (
            !isJustJumped &&
            // Ignore until manual scrolling
            _scrollMode === SCROLL_BY_NATIVE
          ) {
            _scrollDirection = delta < 0 ? SCROLL_UP : SCROLL_DOWN;
          }

          // TODO This will cause glitch in reverse infinite scrolling. Disable this until better solution is found.
          // if (
          //   pendingJump &&
          //   ((_scrollDirection === SCROLL_UP &&
          //     payload - max(pendingJump, 0) <= 0) ||
          //     (_scrollDirection === SCROLL_DOWN &&
          //       payload - min(pendingJump, 0) >= getScrollOffsetMax()))
          // ) {
          //   // Flush if almost reached to start or end
          //   jump += pendingJump;
          //   pendingJump = 0;
          // }

          isSSR = false;

          scrollOffset = payload;
          mutated = UPDATE_SCROLL_EVENT;

          // A scroll that lands with our jump carries the person's own move on top of it. A shrink
          // clamp moves up too, but it leaves the viewport at the end.
          const ownDelta = isJustJumped ? delta - flushedJump : delta;
          if (!isJustJumped || ownDelta < -1) {
            _released = false;
            _atEnd =
              getDistanceFromEnd() <=
              (ownDelta > 0
                ? max(_followEndThreshold, AT_END_TOLERANCE)
                : AT_END_TOLERANCE);
          }

          // Skip unless the viewport may reach the items by the next scroll event, moving as far as this one.
          // Scroll offset may exceed min or max especially in Safari's elastic scrolling.
          const relativeOffset = getRelativeScrollOffset();
          if (
            relativeOffset >= -viewportSize - distance &&
            relativeOffset <= getTotalSize() + distance
          ) {
            mutated += UPDATE_VIRTUAL_STATE;

            // Update synchronously if scrolled a lot
            shouldSync = distance > viewportSize;
          }
          break;
        }
        case ACTION_SCROLL_END: {
          mutated = UPDATE_SCROLL_END_EVENT;
          if (_scrollDirection !== SCROLL_IDLE) {
            jump += pendingJump;
            pendingJump = 0;
            mutated += UPDATE_VIRTUAL_STATE;
          }
          _scrollDirection = SCROLL_IDLE;
          _scrollMode = SCROLL_BY_NATIVE;
          _frozenRange = NULL;
          break;
        }
        case ACTION_ITEM_RESIZE: {
          // Skip if all items are cached and not updated
          if (payload.length) {
            const wasAtEnd = readAtEnd();
            const anchorIndex = getAnchorIndex(payload2);
            const anchorOffset = getItemOffset(anchorIndex);
            setItemSizes(payload, viewportSize);
            // Calculate jump by resize to minimize janks in appearance
            applyJump(getItemOffset(anchorIndex) - anchorOffset);
            settleEnd(wasAtEnd);

            mutated = UPDATE_VIRTUAL_STATE + UPDATE_SIZE_EVENT;

            // Synchronous update is necessary in current design to minimize visible glitch in concurrent rendering.
            // However this seems to be the main cause of the errors from ResizeObserver.
            // https://github.com/inokawa/virtua/issues/470
            //
            // And in React, synchronous update with flushSync after asynchronous update will overtake the asynchronous one.
            // If items resize happens just after scroll, race condition can occur depending on implementation.
            shouldSync = true;
          }
          break;
        }
        case ACTION_VIEWPORT_RESIZE: {
          if (viewportSize !== payload) {
            if (!viewportSize) {
              _isViewportMeasured = shouldSync = true;
              viewportSize = payload;
              _atEnd = getDistanceFromEnd() <= AT_END_TOLERANCE;
            } else {
              const wasAtEnd = readAtEnd();
              viewportSize = payload;
              settleEnd(wasAtEnd);
            }
            mutated = UPDATE_VIRTUAL_STATE + UPDATE_SIZE_EVENT;
          }
          break;
        }
        case ACTION_ITEMS_LENGTH_CHANGE: {
          if (payload !== getLength()) {
            if (payload2) {
              const totalSize = getTotalSize();
              setLength(payload, true);
              applyJump(getTotalSize() - totalSize);
              _scrollMode = SCROLL_BY_SHIFT;
            } else {
              const wasAtEnd = readAtEnd();
              setLength(payload);
              settleEnd(wasAtEnd);
            }
            // https://github.com/inokawa/virtua/issues/552
            // https://github.com/inokawa/virtua/issues/557
            mutated = UPDATE_VIRTUAL_STATE;
          }
          break;
        }
        case ACTION_RELAYOUT: {
          // It never requests a synchronous update, so it's safe to dispatch during render.
          applyJump(payload);
          mutated = UPDATE_VIRTUAL_STATE;
          break;
        }
        case ACTION_START_OFFSET_CHANGE: {
          if (payload !== startSpacerSize) {
            startSpacerSize = payload;
            mutated = UPDATE_VIRTUAL_STATE;
          }
          break;
        }
        case ACTION_MANUAL_SCROLL: {
          _scrollMode = SCROLL_BY_MANUAL_SCROLL;
          break;
        }
        case ACTION_FOLLOW_END_CHANGE: {
          _followEnd = payload;
          break;
        }
        case ACTION_FOLLOW_END_THRESHOLD_CHANGE: {
          _followEndThreshold = payload;
          break;
        }
        case ACTION_RELEASE_END: {
          _atEnd = false;
          _released = true;
          break;
        }
        case ACTION_BEFORE_MANUAL_SMOOTH_SCROLL: {
          _frozenRange = getRange(payload, payload + viewportSize);
          mutated = UPDATE_VIRTUAL_STATE;
          break;
        }
      }

      if (mutated) {
        stateVersion = (stateVersion & MAX_INT_32) + 1;

        subscribers.forEach(([target, cb]) => {
          // Early return to skip React's computation
          if (!(mutated & target)) {
            return;
          }
          // https://github.com/facebook/react/issues/25191
          // https://github.com/facebook/react/blob/a5fc797db14c6e05d4d5c4dbb22a0dd70d41f5d5/packages/react-reconciler/src/ReactFiberWorkLoop.js#L1443-L1447
          cb(shouldSync);
        });
      }
    },
  };
};
