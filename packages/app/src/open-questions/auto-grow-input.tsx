import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentRef,
} from "react";
import type { NativeSyntheticEvent, TextInputContentSizeChangeEventData } from "react-native";
import { FormTextInput } from "@/components/ui/form-field";
import { isWeb } from "@/constants/platform";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useVortonTouch } from "@/vorton-touch";

type FormTextInputProps = ComponentProps<typeof FormTextInput>;
type FormTextInputHandle = ComponentRef<typeof FormTextInput>;

const DEFAULT_MIN_HEIGHT = 20;
const DEFAULT_MAX_HEIGHT = 220;
const NATIVE_CHROME_VERTICAL_PADDING = 14;

export interface AutoGrowAnswerInputProps extends Omit<FormTextInputProps, "multiline"> {
  /** Maximum height in pixels before the multiline field scrolls internally. */
  maxHeight?: number;
  /** Minimum inner text height in pixels (defaults to a single line). */
  minHeight?: number;
  /** Called when Enter (without Shift) is pressed on a desktop pointer device. */
  onSubmit?: () => void;
}

function syncWebTextareaHeight(
  element: HTMLTextAreaElement,
  minHeight: number,
  maxHeight: number,
): void {
  // FormTextInput applies `flex: 1` (flex-basis: 0%) to its input; override flex sizing on web
  // so the textarea's explicit height drives the wrapping chrome View's height.
  element.style.flexGrow = "0";
  element.style.flexShrink = "0";
  element.style.flexBasis = "auto";
  element.style.height = "0px";
  const measured = element.scrollHeight;
  const clamped = Math.min(maxHeight, Math.max(minHeight, measured));
  element.style.height = `${clamped}px`;
  element.style.overflowY = measured > maxHeight ? "auto" : "hidden";
}

/**
 * Multiline answer/note field that starts at a compact single-line height and automatically grows
 * vertically as entered text wraps or gains newlines, up to `maxHeight`. On desktop web, Enter
 * submits while Shift+Enter inserts a newline; on touch devices, Return inserts a newline.
 */
export const AutoGrowAnswerInput = forwardRef<FormTextInputHandle, AutoGrowAnswerInputProps>(
  function AutoGrowAnswerInput(
    {
      maxHeight = DEFAULT_MAX_HEIGHT,
      minHeight = DEFAULT_MIN_HEIGHT,
      onChangeText,
      onSubmit,
      onContentSizeChange,
      resetKey,
      style,
      ...props
    },
    forwardedRef,
  ) {
    const touch = useVortonTouch();
    const innerRef = useRef<FormTextInputHandle | null>(null);
    const onSubmitRef = useRef(onSubmit);
    onSubmitRef.current = onSubmit;
    const [nativeHeight, setNativeHeight] = useState<number>(minHeight);

    const resizeWeb = useCallback(() => {
      if (!isWeb) return;
      const node = innerRef.current?.getNativeRef?.() as unknown as HTMLTextAreaElement | null;
      if (!node || typeof node.scrollHeight !== "number") return;
      syncWebTextareaHeight(node, minHeight, maxHeight);
    }, [maxHeight, minHeight]);

    useImperativeHandle(
      forwardedRef,
      () => ({
        focus: () => innerRef.current?.focus(),
        blur: () => innerRef.current?.blur(),
        isFocused: () => innerRef.current?.isFocused() ?? false,
        getText: () => innerRef.current?.getText() ?? "",
        replaceText: (nextText, selection) => {
          innerRef.current?.replaceText(nextText, selection);
          resizeWeb();
        },
        setSelection: (selection) => innerRef.current?.setSelection(selection),
        reset: () => {
          innerRef.current?.reset();
          if (!isWeb) setNativeHeight(minHeight);
          resizeWeb();
        },
        getNativeRef: () => innerRef.current?.getNativeRef() ?? null,
      }),
      [minHeight, resizeWeb],
    );

    const setRef = useCallback(
      (node: FormTextInputHandle | null) => {
        innerRef.current = node;
        if (node) {
          resizeWeb();
        }
      },
      [resizeWeb],
    );

    useEffect(() => {
      resizeWeb();
    }, [resetKey, resizeWeb]);

    useEffect(() => {
      if (!isWeb) return;
      const node = innerRef.current?.getNativeRef?.() as unknown as HTMLTextAreaElement | null;
      if (!node) return;
      resizeWeb();

      const handleKeyDown = (event: KeyboardEvent) => {
        if (
          !touch &&
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.isComposing &&
          onSubmitRef.current
        ) {
          event.preventDefault();
          onSubmitRef.current();
        }
      };

      const handleInput = () => {
        resizeWeb();
      };

      node.addEventListener("keydown", handleKeyDown);
      node.addEventListener("input", handleInput);
      const observer =
        typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => resizeWeb()) : null;
      observer?.observe(node);

      return () => {
        node.removeEventListener("keydown", handleKeyDown);
        node.removeEventListener("input", handleInput);
        observer?.disconnect();
      };
    }, [resizeWeb, touch]);

    const handleChangeText = useCallback(
      (nextText: string, typed?: boolean) => {
        onChangeText?.(nextText, typed);
        resizeWeb();
      },
      [onChangeText, resizeWeb],
    );

    const handleContentSizeChange = useCallback(
      (event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => {
        onContentSizeChange?.(event);
        if (!isWeb) {
          const measured = Math.ceil(event.nativeEvent.contentSize.height);
          setNativeHeight(Math.min(maxHeight, Math.max(minHeight, measured)));
        }
      },
      [maxHeight, minHeight, onContentSizeChange],
    );

    const nativeSizingStyle = useMemo(
      () =>
        isWeb
          ? undefined
          : inlineUnistylesStyle({
              height: nativeHeight + NATIVE_CHROME_VERTICAL_PADDING,
            }),
      [nativeHeight],
    );

    const combinedStyle = useMemo(
      () => (nativeSizingStyle ? [nativeSizingStyle, style] : style),
      [nativeSizingStyle, style],
    );

    return (
      <FormTextInput
        {...props}
        ref={setRef}
        multiline
        numberOfLines={1}
        resetKey={resetKey}
        onChangeText={handleChangeText}
        onContentSizeChange={handleContentSizeChange}
        style={combinedStyle}
      />
    );
  },
);
