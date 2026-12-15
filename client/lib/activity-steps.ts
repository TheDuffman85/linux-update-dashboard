import type { WsMessage } from "../hooks/useCommandOutput";
import type { ActivityStep } from "./systems";

const GLOBAL_PHASES = new Set(["reconnecting", "rechecking"]);
const TRAILING_ELLIPSIS_PATTERN = /\s*(?:…|\.{3})\s*$/;

function appendText(existing: string | null, next: string): string {
  return `${existing || ""}${next}`;
}

function finalizePendingStep(
  step: ActivityStep | undefined,
  status: "success" | "failed" | "cancelled",
  completedAt?: string
): void {
  if (!step) return;
  if (step.status === "started") {
    step.status = status;
  }
  step.completedAt = completedAt ?? step.completedAt ?? null;
}

export function deriveLiveActivitySteps(messages: WsMessage[]): ActivityStep[] {
  const steps: ActivityStep[] = [];

  for (const message of messages) {
    const current = steps.at(-1);

    switch (message.type) {
      case "started":
        finalizePendingStep(current, "success", message.startedAt);
        steps.push({
          label: null,
          pkgManager: message.pkgManager,
          command: message.command,
          output: null,
          error: null,
          status: "started",
          startedAt: message.startedAt,
          completedAt: null,
        });
        break;
      case "output":
        if (!current) break;
        current.output = appendText(current.output, message.data);
        break;
      case "phase":
        if (!current || GLOBAL_PHASES.has(message.phase)) break;
        current.label = message.phase;
        break;
      case "error":
        if (!current) break;
        current.error = appendText(current.error, message.message);
        if (current.status === "started" || current.status === "warning") {
          current.status = "failed";
        }
        break;
      case "warning": {
        if (!current) break;
        current.error = appendText(current.error, message.message);
        const cancelled = /cancelled/i.test(message.message);
        if (current.status === "started" || (cancelled && current.status === "warning")) {
          current.status = cancelled ? "cancelled" : "warning";
        }
        break;
      }
      case "done":
        // The last step reports its own outcome, such as a refresh that
        // succeeded after restarts that failed on their own steps.
        if (current && message.stepStatus && message.stepStatus !== "started") {
          if (current.status === "started" || message.stepStatus === "cancelled") current.status = message.stepStatus;
          current.completedAt = message.completedAt ?? current.completedAt ?? null;
          break;
        }
        // An earlier warning on the last step must not mask the operation's failure.
        if (!message.success && current?.status === "warning") {
          current.status = "failed";
        }
        finalizePendingStep(
          current,
          current?.status === "cancelled" ? "cancelled" : message.success ? "success" : "failed",
          message.completedAt,
        );
        break;
      default:
        break;
    }
  }

  return steps;
}

export function getActivityStepLabel(step: ActivityStep, index: number): string {
  const label = step.label?.trim().replace(TRAILING_ELLIPSIS_PATTERN, "");
  return label || `Step ${index + 1}`;
}
