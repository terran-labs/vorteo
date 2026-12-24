import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { Button } from "@/components/ui/button";

/** A panel body's code failed to download, as distinct from an error the loaded body throws. */
export class PanelBodyLoadError extends Error {
  constructor(cause: unknown) {
    super("The panel's code failed to download", { cause });
    this.name = "PanelBodyLoadError";
  }
}

interface LazyPanelBodyOptions<Props> {
  load: () => Promise<ComponentType<Props>>;
  /** Shown while the code downloads. */
  fallback: ReactNode;
}

type PreloadablePanelBody<Props> = ComponentType<Props> & { preload: () => Promise<void> };

/**
 * A panel body whose code downloads the first time it shows. A failed download (offline, or a
 * dropped connection) shows a contained error with Retry instead of reaching the app's error
 * screen, and the next attempt, by Retry or by opening the panel again, downloads anew: a
 * `React.lazy` component keeps its first rejection, so a failed one is replaced.
 *
 * `preload` downloads the code ahead. A panel opened after that shows its body at once: through
 * `React.lazy` it would show the fallback first, which React then keeps for 300 ms.
 */
export function lazyPanelBody<Props extends object>({
  load,
  fallback,
}: LazyPanelBodyOptions<Props>): PreloadablePanelBody<Props> {
  let failed = false;
  let body = createBody();

  function createBody(): ComponentType<Props> {
    failed = false;
    return lazy(async () => {
      try {
        return { default: await load() };
      } catch (error) {
        failed = true;
        throw new PanelBodyLoadError(error);
      }
    });
  }

  function currentBody(): ComponentType<Props> {
    if (failed) body = createBody();
    return body;
  }

  async function preload(): Promise<void> {
    const loaded = await load();
    failed = false;
    body = loaded;
  }

  function LazyPanelBody(props: Props) {
    const [attempt, setAttempt] = useState(0);
    // Kept while the panel is open: a preload that ends meanwhile must not remount its body.
    const [Body, setBody] = useState(currentBody);
    const retry = useCallback(() => {
      setBody(currentBody);
      setAttempt((value) => value + 1);
    }, []);
    return (
      <PanelBodyLoadBoundary key={attempt} onRetry={retry}>
        <Suspense fallback={fallback}>
          <Body {...props} />
        </Suspense>
      </PanelBodyLoadBoundary>
    );
  }

  return Object.assign(LazyPanelBody, { preload });
}

interface PanelBodyLoadBoundaryProps {
  children: ReactNode;
  onRetry: () => void;
}

interface PanelBodyLoadBoundaryState {
  error: unknown;
}

class PanelBodyLoadBoundary extends Component<
  PanelBodyLoadBoundaryProps,
  PanelBodyLoadBoundaryState
> {
  state: PanelBodyLoadBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): PanelBodyLoadBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (error instanceof PanelBodyLoadError) {
      console.warn("[Panels] Panel code failed to download", error.cause, info.componentStack);
    }
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    // Only a failed download belongs here; anything the loaded body throws goes on to the
    // app's error screen, as it did before the body loaded lazily.
    if (!(error instanceof PanelBodyLoadError)) throw error;
    return <PanelBodyLoadFailed onRetry={this.props.onRetry} />;
  }
}

function reloadPage() {
  if (isWeb) window.location.reload();
}

function PanelBodyLoadFailed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <View style={styles.container} testID="panel-body-load-failed">
      <Text style={styles.message}>{t("panels.loadFailed")}</Text>
      <View style={styles.actions}>
        {isWeb ? (
          <Button variant="outline" onPress={reloadPage} testID="panel-body-load-reload">
            {t("common.actions.reload")}
          </Button>
        ) : null}
        <Button variant="outline" onPress={onRetry} testID="panel-body-load-retry">
          {t("common.actions.retry")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Covers the whole panel, above any loading overlay its host shows until the body is ready.
  container: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface0,
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
