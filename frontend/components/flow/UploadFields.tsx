import { FileAudio, FileText, X } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { FileInput } from "@astryxdesign/core/FileInput";
import { Icon } from "@astryxdesign/core/Icon";
import { Item } from "@astryxdesign/core/Item";
import { List } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { FileName } from "@/components/flow/ResultFiles";
import type { RunContractStepInput } from "@/lib/api";
import { fileAccept, uploadFieldLabel, uploadFieldTakes, type ChosenFile } from "@/lib/flow-session";
import { formatBytes } from "@/lib/format";
import { isAudioInput } from "@/lib/upload";
import styles from "@/components/flow/UploadFields.module.css";

// A file can be dragged only where the file manager fits beside the page, with a mouse: there the field is a drop zone.
const DRAGGABLE = "(min-width: 768px) and (pointer: fine)";
// The design system's field keeps no files here (the list under it shows them), so its value never changes.
const NONE_HELD: File[] = [];

/** An upload field's file chooser by its step, which carries the step's id. */
const chooserOf = (stepId: string) =>
  [...document.querySelectorAll<HTMLInputElement>("[data-upload-field]")].find((input) => input.dataset.uploadField === stepId) ?? null;

/** The control that opens an upload field's chooser, so a problem can move focus to it: the field's one button. */
export function uploadFieldControl(stepId: string): HTMLElement | null {
  return chooserOf(stepId)?.closest(".astryx-field")?.querySelector<HTMLElement>("button") ?? null;
}

/** Opens an upload field's file chooser, as a press on the field does: for the page's primary action. */
export function openUploadField(stepId: string): void {
  chooserOf(stepId)?.click();
}

/** The author's help text as a sentence, so what the field takes can follow it. */
const sentence = (text: string | undefined) => {
  const trimmed = text?.trim() ?? "";
  return trimmed && !/[.!?:]$/.test(trimmed) ? `${trimmed}.` : trimmed;
};

function placeholder(one: boolean, held: boolean, draggable: boolean): string {
  if (draggable) {
    if (one) return held ? "Dra en annan fil hit eller klicka för att byta." : "Dra en fil hit eller klicka för att välja en.";
    return held ? "Dra fler filer hit eller klicka för att lägga till." : "Dra filer hit eller klicka för att välja.";
  }
  if (one) return held ? "Byt fil" : "Välj fil";
  return held ? "Lägg till fler filer" : "Välj filer";
}

/**
 * The flow's upload fields, one for each step that takes files (uploadFieldSteps), in the flow's order: the author's
 * name and help text for the step, what the step takes, and the files chosen for it, each with its size and its own
 * Ta bort. Choosing or dropping adds to the field; a field that takes one file takes the latest in the earlier one's
 * place. The fields stand first in the details form (DetailsForm), so they follow the details wherever the page puts
 * them. The files and what a pick was answered are the session's.
 */
export function UploadFields({
  steps,
  files,
  problems,
  missing,
  makesText = false,
  onAdd,
  onRemove,
}: {
  steps: readonly RunContractStepInput[];
  files: Record<string, readonly ChosenFile[]>;
  /** What a field's last pick was answered, by step id. */
  problems: Record<string, string>;
  /** Required fields a send found empty, by step id. */
  missing: readonly string[];
  /** The flow ends in text, not a file. */
  makesText?: boolean;
  onAdd: (stepId: string, files: File[]) => void;
  onRemove: (stepId: string, file: ChosenFile) => void;
}) {
  return steps.map((step) => (
    <UploadField
      key={step.step_id}
      step={step}
      label={uploadFieldLabel(step, steps)}
      files={files[step.step_id] ?? []}
      error={
        missing.includes(step.step_id)
          ? `Lägg till ${step.max_files === 1 ? "en fil" : "minst en fil"} för att skapa ${makesText ? "texten" : "dokumentet"}.`
          : problems[step.step_id]
      }
      onAdd={(picked) => onAdd(step.step_id, picked)}
      onRemove={(file) => onRemove(step.step_id, file)}
    />
  ));
}

function UploadField({
  step,
  label,
  files,
  error,
  onAdd,
  onRemove,
}: {
  step: RunContractStepInput;
  label: string;
  files: readonly ChosenFile[];
  error: string | undefined;
  onAdd: (files: File[]) => void;
  onRemove: (file: ChosenFile) => void;
}) {
  const field = useRef<HTMLDivElement>(null);
  const draggable = useMediaQuery(DRAGGABLE);
  // A removal is said once: the row it was pressed in is gone.
  const [removed, setRemoved] = useState("");
  const one = step.max_files === 1;
  const audio = isAudioInput(step);
  const accepted = step.accepted_mimetypes;
  // The design system's field checks a pick against `accept` itself and takes no wildcard for every type: such a step's
  // chooser shows all files, and the session checks the pick.
  const accept = accepted?.some((type) => type.trim() === "*/*") ? undefined : (fileAccept(accepted) ?? (audio ? "audio/*" : undefined));
  const common = {
    "data-upload-field": step.step_id,
    label,
    description: [sentence(step.description), uploadFieldTakes(step)].filter(Boolean).join(" ") || undefined,
    isOptional: step.required === false,
    isRequired: step.required !== false,
    accept,
    mode: draggable ? "dropzone" : "input",
    placeholder: placeholder(one, files.length > 0, draggable),
    status: error ? ({ type: "error", message: error } as const) : undefined,
    statusVariant: "detached",
    width: "100%",
  } as const;

  function remove(file: ChosenFile, index: number) {
    onRemove(file);
    setRemoved(`${file.filename} togs bort.`);
    // The pressed button is gone with its row: the focus goes to the next file's, the last one's, or the field's own.
    requestAnimationFrame(() => {
      const buttons = field.current?.querySelectorAll<HTMLElement>("[data-remove-file]") ?? [];
      (buttons[Math.min(index, buttons.length - 1)] ?? uploadFieldControl(step.step_id))?.focus();
    });
  }

  return (
    <VStack ref={field} gap={2}>
      {one ? (
        <FileInput {...common} value={null} onChange={(picked) => picked && !Array.isArray(picked) && (setRemoved(""), onAdd([picked]))} />
      ) : (
        <FileInput {...common} isMultiple value={NONE_HELD} onChange={(picked) => Array.isArray(picked) && (setRemoved(""), onAdd(picked))} />
      )}
      <VisuallyHidden as="p" role="status">
        {removed}
      </VisuallyHidden>
      {files.length > 0 && (
        <List aria-label={`Valda filer: ${label}`} className={styles.files}>
          {files.map((file, index) => (
            // A person may choose two files of one name: the row is the file's place in the field.
            <HStack key={index} as="li" vAlign="center" gap={2}>
              <Item
                className={styles.file}
                startContent={<Icon icon={audio ? FileAudio : FileText} color="secondary" />}
                label={
                  <Text>
                    <FileName name={file.filename} />
                  </Text>
                }
                description={formatBytes(file.blob.size)}
              />
              <Button
                data-remove-file
                variant="ghost"
                isIconOnly
                icon={<Icon icon={X} />}
                label={`Ta bort ${file.filename}`}
                onClick={() => remove(file, index)}
              />
            </HStack>
          ))}
        </List>
      )}
    </VStack>
  );
}
