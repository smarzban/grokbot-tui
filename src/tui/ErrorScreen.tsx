import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import type { HostErrorKind } from "../client/types.js";
import { isCtrlKey } from "./keys.js";

export function errorTitle(kind: HostErrorKind): string {
  switch (kind) {
    case "missing-auth":
      return "Missing gateway token";
    case "unauthorized":
      return "Gateway rejected the token";
    case "host-down":
      return "Grok Bot host is down";
    default:
      return "Something went wrong";
  }
}

export function errorHint(kind: HostErrorKind): string {
  switch (kind) {
    case "missing-auth":
      return "Copy .env.example to .env, set GROKBOT_GATEWAY_TOKEN, or sign in to the Grok Bot desktop app and retry.";
    case "unauthorized":
      return "The token in GROKBOT_GATEWAY_TOKEN or the desktop session is wrong or expired. Do not paste it here.";
    case "host-down":
      return "Start the host, check GROKBOT_GATEWAY_URL (Tailscale or SSH tunnel), or run npm start -- --mock.";
    default:
      return "See README for how to connect. Esc/q quits.";
  }
}

type Props = {
  kind: HostErrorKind;
  message: string;
  onRetry: () => void;
};

export function ErrorScreen({ kind, message, onRetry }: Props) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const width = Math.max(40, columns || 80);
  const height = Math.max(12, rows || 24);

  useInput((input, key) => {
    if (isCtrlKey(input, key, "c")) {
      exit();
      return;
    }
    if (input === "q" || key.escape) {
      exit();
      return;
    }
    if (input === "r") {
      onRetry();
    }
  });

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box borderStyle="round" borderColor="red" paddingX={1} height={3} overflow="hidden">
        <Text color="red" bold>
          {errorTitle(kind)}
        </Text>
      </Box>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        flexGrow={1}
        overflow="hidden"
      >
        <Text>{message}</Text>
        <Box marginTop={1}>
          <Text dimColor>{errorHint(kind)}</Text>
        </Box>
      </Box>
      <Box borderStyle="round" borderColor="gray" paddingX={1} height={3} overflow="hidden">
        <Text dimColor>r retry  ·  q quit</Text>
      </Box>
    </Box>
  );
}
