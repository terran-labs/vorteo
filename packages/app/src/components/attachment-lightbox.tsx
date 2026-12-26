import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Download, ExternalLink, ChevronLeft, ChevronRight, X } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata } from "@/attachments/types";
import { useAttachmentPreviewUrl } from "@/attachments/use-attachment-preview-url";
import { isNative, isWeb } from "@/constants/platform";
import { SPACING } from "@/styles/theme";
import { useOwnedWindowChromeObstruction, WindowChromeRootRegion } from "@/utils/desktop-window";
import { ZoomableImage } from "@/components/zoomable-viewport/image";
import type { ViewportSize } from "@/components/zoomable-viewport/geometry";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { downloadImage, openImage } from "./lightbox-file";
import type { ZoomableViewportAction } from "./zoomable-viewport/types";

export interface LightboxImage {
  uri: string;
  fileName: string;
}

export type ImageLightboxSource =
  | { type: "attachment"; metadata: AttachmentMetadata }
  | { type: "uri"; uri: string; gallery?: LightboxImage[]; contentSize?: ViewportSize };

interface AttachmentLightboxProps {
  source: ImageLightboxSource | null;
  onClose: () => void;
  reviewAction?: ZoomableViewportAction;
}

const ModalRoot = isNative ? GestureHandlerRootView : View;
const LIGHTBOX_FIT = { padding: SPACING[2] };

function resolveFileName(selected: LightboxImage | undefined, metadata: AttachmentMetadata | null) {
  return selected?.fileName || metadata?.fileName || "image";
}

function useLightboxImage(source: ImageLightboxSource | null) {
  const metadata = source?.type === "attachment" ? source.metadata : null;
  const attachmentUrl = useAttachmentPreviewUrl(metadata);
  const direct = source?.type === "uri" ? source : null;
  const gallery = direct?.gallery;
  const [selection, setSelection] = useState<LightboxImage | null>(null);
  const uri = direct?.uri ?? attachmentUrl;
  const selected =
    selection && gallery?.includes(selection)
      ? selection
      : gallery?.find((entry) => entry.uri === uri);
  const url = selected?.uri ?? uri;
  const fileName = resolveFileName(selected, metadata);

  const navigate = useCallback(
    (direction: number) => {
      if (!gallery || !selected) return;
      setSelection(
        gallery[(gallery.indexOf(selected) + direction + gallery.length) % gallery.length],
      );
    },
    [gallery, selected],
  );
  const multiple = Boolean(gallery && gallery.length > 1);
  const contentSize = direct?.contentSize;
  return { url, fileName, navigate, multiple, contentSize };
}

export function AttachmentLightbox({ source, onClose, reviewAction }: AttachmentLightboxProps) {
  const { t } = useTranslation();
  const { url, fileName, navigate, multiple, contentSize } = useLightboxImage(source);
  const [actionError, setActionError] = useState<string | null>(null);
  const [errored, setErrored] = useState(false);
  const modalLayer = useGlobalOverlayLayer("modal", source !== null);

  useEffect(() => {
    setActionError(null);
    setErrored(false);
  }, [url]);

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      const step = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
      if (event.key !== "Escape" && !(step && multiple)) return false;
      event.preventDefault();
      event.stopPropagation();
      if (step) navigate(step);
      else onClose();
      return true;
    },
    [multiple, navigate, onClose],
  );
  const setOverlayScope = useOverlayRegistration({
    keys: multiple ? ["Escape", "ArrowLeft", "ArrowRight"] : ["Escape"],
    active: source !== null,
    layer: modalLayer,
    onKeyDown: handleOverlayKeyDown,
  });

  const actions = useMemo(() => {
    const buttons: ZoomableViewportAction[] = [];
    if (multiple)
      buttons.push(
        {
          icon: ChevronLeft,
          label: "Previous image",
          onPress: () => navigate(-1),
          testID: "attachment-lightbox-previous",
        },
        {
          icon: ChevronRight,
          label: "Next image",
          onPress: () => navigate(1),
          testID: "attachment-lightbox-next",
        },
      );
    if (url) {
      buttons.push({
        icon: Download,
        label: isNative ? "Save or share image" : "Download image",
        testID: "attachment-lightbox-download",
        onPress: () => {
          setActionError(null);
          void downloadImage(url, fileName).catch(() =>
            setActionError("Could not save this image."),
          );
        },
      });
      if (!isNative || /^https?:/i.test(url))
        buttons.push({
          icon: ExternalLink,
          label: "Open in browser",
          testID: "attachment-lightbox-browser",
          onPress: () => {
            setActionError(null);
            void openImage(url, fileName).catch(() =>
              setActionError("Could not open this image in a browser."),
            );
          },
        });
    }
    if (reviewAction) buttons.push(reviewAction);
    buttons.push({
      icon: X,
      label: t("message.attachments.closeImage"),
      onPress: onClose,
      testID: "attachment-lightbox-close",
    });
    return buttons;
  }, [fileName, multiple, navigate, onClose, reviewAction, t, url]);

  const handleImageError = useCallback(() => setErrored(true), []);
  const webPortalStyle = useMemo<CSSProperties>(
    () => ({
      position: "fixed",
      inset: 0,
      zIndex: modalLayer,
      display: "flex",
      pointerEvents: "auto",
      // Keep the full-screen lightbox out of any underlying Electron/PWA titlebar drag region.
      WebkitAppRegion: "no-drag",
    }),
    [modalLayer],
  );

  if (!source) {
    return null;
  }

  const hasError = errored || !url;

  const content = (
    <ModalRoot style={styles.root}>
      {/* The modal is its own window: its insets are the window's, not the ones left where the
          image was opened (inside a sheet tab, the bottom one is already spent). */}
      <SafeAreaProvider>
        <WindowChromeRootRegion corners="both">
          <View ref={setOverlayScope} style={styles.root}>
            <Pressable
              testID="attachment-lightbox-backdrop"
              accessibilityRole="button"
              accessibilityLabel={t("message.attachments.dismissImage")}
              onPress={onClose}
              style={styles.backdrop}
            />
            <LightboxImageArea>
              {hasError ? (
                <Text style={styles.errorText}>{t("message.attachments.imageLoadFailed")}</Text>
              ) : (
                <ZoomableImage
                  key={url}
                  onSwipe={multiple ? navigate : undefined}
                  accessibilityLabel={t("composer.attachments.openImage")}
                  actions={actions}
                  contentSize={contentSize}
                  fit={LIGHTBOX_FIT}
                  onError={handleImageError}
                  onPressOutsideContent={onClose}
                  style={styles.imageViewport}
                  testID="attachment-lightbox"
                  uri={url}
                />
              )}
            </LightboxImageArea>
            {actionError && (
              <Text accessibilityRole="alert" style={styles.errorText}>
                {actionError}
              </Text>
            )}
          </View>
        </WindowChromeRootRegion>
      </SafeAreaProvider>
    </ModalRoot>
  );

  if (isWeb && typeof document !== "undefined") {
    return createPortal(
      <OverlayLayerProvider layer={modalLayer}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("composer.attachments.openImage")}
          data-testid="attachment-lightbox-portal"
          style={webPortalStyle}
        >
          {content}
        </div>
      </OverlayLayerProvider>,
      getOverlayRoot(),
    );
  }

  return (
    <Modal transparent animationType="fade" statusBarTranslucent visible onRequestClose={onClose}>
      {content}
    </Modal>
  );
}

function LightboxImageArea({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const topRightChrome = useOwnedWindowChromeObstruction("top-right");
  const style = useMemo(
    () => [
      styles.contentLayer,
      {
        // Clear top-right window controls vertically (like PreviewWindow) so the image stays centered.
        paddingTop: Math.max(insets.top, topRightChrome?.height ?? 0),
        paddingRight: insets.right,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
      },
    ],
    [insets.bottom, insets.left, insets.right, insets.top, topRightChrome?.height],
  );
  return (
    <View pointerEvents="box-none" style={style}>
      <View pointerEvents="box-none" style={styles.imageArea}>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(0,0,0,0.9)",
  },
  contentLayer: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  imageArea: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  imageViewport: {
    flex: 1,
    width: "100%",
    alignSelf: "center",
  },
  errorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
