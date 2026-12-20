import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@meldgrove/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@meldgrove/ui/card";
import { CopyButton } from "@meldgrove/ui/copy-button";
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "@meldgrove/ui/field";
import { Input } from "@meldgrove/ui/input";
import { Label } from "@meldgrove/ui/label";
import { NativeSelect, NativeSelectOption } from "@meldgrove/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@meldgrove/ui/radio-group";
import { SecretField } from "@meldgrove/ui/secret-field";
import { SecretInput } from "@meldgrove/ui/secret-input";
import { Spinner } from "@meldgrove/ui/spinner";
import { Textarea } from "@meldgrove/ui/textarea";
import { HOURLY_STEPS, type Retention } from "@backup/shared/api/schedule";
import { GMAIL_SCOPE, sourceInputSchema, type Source, type SourceKind } from "@backup/shared/api/sources";
import { describedBy, FormErrors, SwitchField, TextField } from "@/components/form-fields";
import { useT } from "@/i18n";
import { ApiError } from "@/lib/api";
import { errorAt, otherErrors, serverFieldErrors, validate, type FieldErrors } from "@/lib/form";
import { targetQuery } from "@/modules/target/api";
import { useCreateSource, useUpdateSource } from "./api";
import {
  addressesOf,
  fileTypesOf,
  folderRow,
  initialValues,
  linesOf,
  readServiceAccountKey,
  RETENTION_KEYS,
  SIZE_UNITS,
  toSourceInput,
  type HourlyStep,
  type SizeUnit,
  type SourceFormValues,
} from "./form";
import { messages } from "./messages";
import { AgentTokenDialog, useDayName, useRetentionText } from "./parts";

/** The OAuth scope the service account needs (domain-wide delegation). */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

/** The read scopes of the HubSpot service key (docs/sources.md lists them too). */
export const HUBSPOT_SCOPES = [
  "crm.objects.contacts.read",
  "crm.objects.companies.read",
  "crm.objects.deals.read",
  "crm.objects.tickets.read",
  "crm.objects.owners.read",
  "sales-email-read",
  "crm.schemas.contacts.read",
  "crm.schemas.companies.read",
  "crm.schemas.deals.read",
];

/** Paths of the fields this form shows; other messages go above the buttons. */
const SHOWN =
  /^(name|enabled|monitoring\..+|schedule(\..+)?|retention(\..+)?|config\.(.+)|secrets\.(serviceAccountKey|clientSecret|secretAccessKey|token|accessToken))$/;

const RETENTION_LABELS = {
  last: "keepLast",
  hourly: "keepHourly",
  daily: "keepDaily",
  weekly: "keepWeekly",
  monthly: "keepMonthly",
  yearly: "keepYearly",
} as const satisfies Record<keyof Retention, keyof typeof messages.en>;

type Change = <K extends keyof SourceFormValues>(key: K, value: SourceFormValues[K]) => void;
type Part = { values: SourceFormValues; change: Change; errors: FieldErrors };

function ScheduleCard({ values, change, errors, timezone }: Part & { timezone: string | undefined }) {
  const t = useT(messages);
  const dayName = useDayName();
  const repeatError = errors["schedule"] ?? errors["schedule.type"];
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("schedule")}</h2>
        </CardTitle>
        <CardDescription>
          {timezone ? t("timezone", { zone: timezone }) : t("timezoneUnknown")}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 sm:grid-cols-3">
        <Field data-invalid={repeatError ? true : undefined}>
          <FieldLabel htmlFor="schedule-type">{t("repeat")}</FieldLabel>
          <NativeSelect
            id="schedule-type"
            wrapperClassName="w-full"
            value={values.scheduleType}
            onChange={(event) =>
              change("scheduleType", event.target.value as SourceFormValues["scheduleType"])
            }
          >
            <NativeSelectOption value="hourly">{t("hourly")}</NativeSelectOption>
            <NativeSelectOption value="daily">{t("daily")}</NativeSelectOption>
            <NativeSelectOption value="weekly">{t("weekly")}</NativeSelectOption>
          </NativeSelect>
          {repeatError ? <FieldError>{repeatError}</FieldError> : null}
        </Field>
        {values.scheduleType === "hourly" ? (
          <>
            <Field data-invalid={errors["schedule.every"] ? true : undefined}>
              <FieldLabel htmlFor="schedule-every">{t("every")}</FieldLabel>
              <NativeSelect
                id="schedule-every"
                wrapperClassName="w-full"
                value={String(values.every)}
                onChange={(event) => change("every", Number(event.target.value) as HourlyStep)}
              >
                {HOURLY_STEPS.map((step) => (
                  <NativeSelectOption key={step} value={step}>
                    {t("hours", { count: step })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {errors["schedule.every"] ? <FieldError>{errors["schedule.every"]}</FieldError> : null}
            </Field>
            <TextField
              id="schedule-minute"
              label={t("minute")}
              hint={t("minuteHint")}
              type="number"
              inputMode="numeric"
              min={0}
              max={59}
              value={values.minute}
              onChange={(value) => change("minute", value)}
              error={errors["schedule.minute"]}
            />
          </>
        ) : (
          <>
            {values.scheduleType === "weekly" ? (
              <Field data-invalid={errors["schedule.day"] ? true : undefined}>
                <FieldLabel htmlFor="schedule-day">{t("day")}</FieldLabel>
                <NativeSelect
                  id="schedule-day"
                  wrapperClassName="w-full"
                  value={String(values.day)}
                  onChange={(event) => change("day", Number(event.target.value))}
                >
                  {[0, 1, 2, 3, 4, 5, 6].map((day) => (
                    <NativeSelectOption key={day} value={day}>
                      {dayName(day)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {errors["schedule.day"] ? <FieldError>{errors["schedule.day"]}</FieldError> : null}
              </Field>
            ) : null}
            <TextField
              id="schedule-time"
              label={t("time")}
              type="time"
              required
              value={values.time}
              onChange={(value) => change("time", value)}
              error={errors["schedule.time"]}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function RetentionCard({ values, change, errors }: Part) {
  const t = useT(messages);
  const retentionText = useRetentionText();
  const counts = Object.fromEntries(
    RETENTION_KEYS.map((key) => [key, Number(values.retention[key]) || 0]),
  ) as Retention;
  // Without these, the upkeep can remove an hourly source's snapshots of the same day.
  const dailyOnly = values.scheduleType === "hourly" && counts.last <= 1 && counts.hourly === 0;
  const error = errorAt(errors, "retention");
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("retention")}</h2>
        </CardTitle>
        <CardDescription id="retention-hint">{t("retentionHint")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
          {RETENTION_KEYS.map((key) => (
            <Field key={key} data-invalid={errors[`retention.${key}`] ? true : undefined}>
              <FieldLabel htmlFor={`retention-${key}`}>{t(RETENTION_LABELS[key])}</FieldLabel>
              <Input
                id={`retention-${key}`}
                type="number"
                inputMode="numeric"
                min={0}
                value={values.retention[key]}
                aria-invalid={errors[`retention.${key}`] ? true : undefined}
                aria-describedby="retention-hint retention-summary"
                onChange={(event) => change("retention", { ...values.retention, [key]: event.target.value })}
              />
            </Field>
          ))}
        </div>
        <div id="retention-summary" className="text-muted-foreground grid gap-1 text-sm" aria-live="polite">
          <p>{retentionText(counts)}</p>
          {dailyOnly ? <p>{t("retentionHourly")}</p> : null}
        </div>
        {error ? <FieldError>{error}</FieldError> : null}
      </CardContent>
    </Card>
  );
}

/**
 * The service account's JSON key (write-only) and what domain-wide
 * delegation needs: the key's client ID and the scope (Google Drive, Gmail).
 */
function ServiceAccountFields({
  id,
  scope,
  stored,
  values,
  change,
  errors,
}: Part & {
  id: string;
  scope: string;
  stored: { serviceAccountEmail: string | null; serviceAccountClientId: string | null } | null;
}) {
  const t = useT(messages);
  const pasted = readServiceAccountKey(values.serviceAccountKey);
  const clientId = pasted?.clientId ?? stored?.serviceAccountClientId ?? null;
  const keyError = errors["secrets.serviceAccountKey"];
  const storedEmail = stored?.serviceAccountEmail ?? null;
  const keyId = `${id}-key`;
  return (
    <>
      <Field data-invalid={keyError ? true : undefined}>
        <FieldLabel htmlFor={keyId}>{t("serviceAccountKey")}</FieldLabel>
        <SecretInput
          id={keyId}
          autoComplete="off"
          inputClassName="font-mono text-xs"
          placeholder={'{ "type": "service_account", … }'}
          value={values.serviceAccountKey}
          aria-invalid={keyError ? true : undefined}
          aria-describedby={describedBy(keyId, true, keyError)}
          onChange={(event) => change("serviceAccountKey", event.target.value)}
        />
        <FieldDescription id={`${keyId}-hint`}>
          {storedEmail ? t("keyStored", { email: storedEmail }) : t("keyHint")}
        </FieldDescription>
        {keyError ? <FieldError id={`${keyId}-error`}>{keyError}</FieldError> : null}
      </Field>
      <section
        className="bg-muted/50 grid gap-3 rounded-lg border p-4 text-sm"
        aria-labelledby={`${id}-delegation`}
      >
        <h3 id={`${id}-delegation`} className="font-medium">
          {t("delegationTitle")}
        </h3>
        <p className="text-muted-foreground">{t("delegationText")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="bg-background rounded-md border px-2 py-1 font-mono text-xs break-all">
            {scope}
          </code>
          <CopyButton text={scope} />
        </div>
        <div className="grid gap-1">
          <span className="font-medium">{t("clientId")}</span>
          {clientId ? (
            <div className="flex flex-wrap items-center gap-2">
              <code className="bg-background rounded-md border px-2 py-1 font-mono text-xs">{clientId}</code>
              <CopyButton text={clientId} />
            </div>
          ) : (
            <span className="text-muted-foreground">{t("clientIdUnknown")}</span>
          )}
        </div>
      </section>
    </>
  );
}

function DriveCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const stored = source?.kind === "google_drive" ? source.config : null;
  const foldersError = errors["config.scope.folders"];
  const setFolder = (index: number, part: "id" | "label", value: string) =>
    change(
      "folders",
      values.folders.map((folder, i) => (i === index ? { ...folder, [part]: value } : folder)),
    );
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("driveTitle")}</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-6">
        <TextField
          id="drive-subject"
          label={t("subject")}
          hint={t("subjectHint")}
          type="email"
          autoComplete="off"
          value={values.subject}
          onChange={(value) => change("subject", value)}
          error={errors["config.subject"]}
        />
        <FieldSet>
          <FieldLegend variant="label">{t("scope")}</FieldLegend>
          <RadioGroup
            value={values.scopeType}
            onValueChange={(value) => change("scopeType", value as SourceFormValues["scopeType"])}
            className="flex flex-wrap gap-6"
          >
            <div className="flex items-center gap-2">
              <RadioGroupItem id="scope-shared-drive" value="shared_drive" />
              <Label htmlFor="scope-shared-drive">{t("scopeSharedDrive")}</Label>
            </div>
            <div className="flex items-center gap-2">
              <RadioGroupItem id="scope-folders" value="folders" />
              <Label htmlFor="scope-folders">{t("scopeFolders")}</Label>
            </div>
            <div className="flex items-center gap-2">
              <RadioGroupItem id="scope-all-shared-drives" value="all_shared_drives" />
              <Label htmlFor="scope-all-shared-drives">{t("scopeAllSharedDrives")}</Label>
            </div>
          </RadioGroup>
          {values.scopeType === "all_shared_drives" ? (
            <p className="text-muted-foreground text-sm">{t("allSharedDrivesHint")}</p>
          ) : values.scopeType === "shared_drive" ? (
            <TextField
              id="drive-id"
              label={t("driveId")}
              hint={t("driveIdHint")}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              value={values.driveId}
              onChange={(value) => change("driveId", value)}
              error={errors["config.scope.driveId"]}
            />
          ) : (
            <div className="grid gap-3">
              <p className="text-muted-foreground text-sm" id="folders-hint">
                {t("foldersHint")}
              </p>
              <div className="text-muted-foreground hidden grid-cols-[1fr_1fr_auto] gap-2 text-sm font-medium sm:grid">
                <span>{t("folderId")}</span>
                <span>{t("folderLabel")}</span>
                <span className="w-9" />
              </div>
              {values.folders.map((folder, index) => {
                const idError = errors[`config.scope.folders.${index}.id`];
                const labelError = errors[`config.scope.folders.${index}.label`];
                return (
                  <div key={folder.key} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                    <div className="grid gap-1">
                      <Input
                        aria-label={t("folderIdNumbered", { index: index + 1 })}
                        placeholder={t("folderId")}
                        className="font-mono"
                        spellCheck={false}
                        autoComplete="off"
                        value={folder.id}
                        aria-invalid={idError ? true : undefined}
                        onChange={(event) => setFolder(index, "id", event.target.value)}
                      />
                      {idError ? <FieldError>{idError}</FieldError> : null}
                    </div>
                    <div className="grid gap-1">
                      <Input
                        aria-label={t("folderLabelNumbered", { index: index + 1 })}
                        placeholder={t("folderLabel")}
                        autoComplete="off"
                        value={folder.label}
                        aria-invalid={labelError ? true : undefined}
                        onChange={(event) => setFolder(index, "label", event.target.value)}
                      />
                      {labelError ? <FieldError>{labelError}</FieldError> : null}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("removeFolder", { index: index + 1 })}
                      disabled={values.folders.length <= 1}
                      onClick={() =>
                        change(
                          "folders",
                          values.folders.filter((_, i) => i !== index),
                        )
                      }
                    >
                      <Trash2 />
                    </Button>
                  </div>
                );
              })}
              {foldersError ? <FieldError>{foldersError}</FieldError> : null}
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={values.folders.length >= 50}
                  onClick={() => change("folders", [...values.folders, folderRow()])}
                >
                  <Plus />
                  {t("addFolder")}
                </Button>
              </div>
            </div>
          )}
        </FieldSet>
        <ServiceAccountFields
          id="drive"
          scope={DRIVE_SCOPE}
          stored={stored}
          values={values}
          change={change}
          errors={errors}
        />
      </CardContent>
    </Card>
  );
}

function GmailCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const stored = source?.kind === "gmail" ? source.config : null;
  // The first message about the mailboxes; one about an address names it.
  const key = Object.keys(errors).find((item) => /^config\.users(\.\d+)?$/.test(item));
  const address = key?.startsWith("config.users.")
    ? addressesOf(values.users)[Number(key.slice("config.users.".length))]
    : undefined;
  const error = key && address ? t("addressError", { address, message: errors[key]! }) : key && errors[key];
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("gmailTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("gmailHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor="gmail-users">{t("mailboxes")}</FieldLabel>
          <Textarea
            id="gmail-users"
            rows={4}
            autoComplete="off"
            spellCheck={false}
            placeholder={"ada@example.org\ngrace@example.org"}
            value={values.users}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy("gmail-users", true, error)}
            onChange={(event) => change("users", event.target.value)}
          />
          <FieldDescription id="gmail-users-hint">{t("mailboxesHint")}</FieldDescription>
          {error ? <FieldError id="gmail-users-error">{error}</FieldError> : null}
        </Field>
        <ServiceAccountFields
          id="gmail"
          scope={GMAIL_SCOPE}
          stored={stored}
          values={values}
          change={change}
          errors={errors}
        />
      </CardContent>
    </Card>
  );
}

function PersonioCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const hint = source?.kind === "personio" ? source.config.clientSecretHint : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("personioTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("personioHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <TextField
          id="personio-url"
          label={t("baseUrl")}
          hint={t("baseUrlHint")}
          type="url"
          autoComplete="off"
          value={values.baseUrl}
          onChange={(value) => change("baseUrl", value)}
          error={errors["config.baseUrl"]}
        />
        <TextField
          id="personio-client-id"
          label={t("personioClientId")}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={values.clientId}
          onChange={(value) => change("clientId", value)}
          error={errors["config.clientId"]}
        />
        <SecretField
          id="personio-secret"
          label={t("clientSecret")}
          stored={hint !== null}
          hint={hint}
          value={values.clientSecret}
          onChange={(value) => change("clientSecret", value)}
          error={errors["secrets.clientSecret"]}
        />
        <SwitchField
          id="personio-documents"
          label={t("documents")}
          hint={t("documentsHint")}
          checked={values.documents}
          onChange={(checked) => change("documents", checked)}
        />
      </CardContent>
    </Card>
  );
}

function S3BucketCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const hint = source?.kind === "s3_bucket" ? source.config.secretAccessKeyHint : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("s3Title")}</h2>
        </CardTitle>
        <CardDescription>{t("s3Help")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <TextField
            id="s3-endpoint"
            label={t("s3Endpoint")}
            hint={t("s3EndpointHint")}
            type="url"
            autoComplete="off"
            placeholder="https://fsn1.your-objectstorage.com"
            value={values.endpoint}
            onChange={(value) => change("endpoint", value)}
            error={errors["config.endpoint"]}
          />
        </div>
        <TextField
          id="s3-region"
          label={t("s3Region")}
          hint={t("s3RegionHint")}
          autoComplete="off"
          placeholder="fsn1"
          value={values.region}
          onChange={(value) => change("region", value)}
          error={errors["config.region"]}
        />
        <TextField
          id="s3-bucket"
          label={t("s3Bucket")}
          autoComplete="off"
          spellCheck={false}
          value={values.bucket}
          onChange={(value) => change("bucket", value)}
          error={errors["config.bucket"]}
        />
        <TextField
          id="s3-prefix"
          label={t("s3Prefix")}
          hint={t("s3PrefixHint")}
          autoComplete="off"
          spellCheck={false}
          value={values.prefix}
          onChange={(value) => change("prefix", value)}
          error={errors["config.prefix"]}
        />
        <TextField
          id="s3-access-key"
          label={t("s3AccessKey")}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={values.accessKeyId}
          onChange={(value) => change("accessKeyId", value)}
          error={errors["config.accessKeyId"]}
        />
        <div className="sm:col-span-2">
          <SecretField
            id="s3-secret-key"
            label={t("s3SecretKey")}
            stored={hint !== null}
            hint={hint}
            value={values.secretAccessKey}
            onChange={(value) => change("secretAccessKey", value)}
            error={errors["secrets.secretAccessKey"]}
          />
        </div>
      </CardContent>
    </Card>
  );
}

function GithubCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const hint = source?.kind === "github" ? source.config.tokenHint : null;
  const repositoriesError = errorAt(errors, "config.repositories");
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("githubTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("githubHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <FieldSet>
          <FieldLegend variant="label">{t("scope")}</FieldLegend>
          <RadioGroup
            value={values.githubScope}
            onValueChange={(value) => change("githubScope", value as SourceFormValues["githubScope"])}
            className="flex flex-wrap gap-6"
          >
            <div className="flex items-center gap-2">
              <RadioGroupItem id="github-scope-organization" value="organization" />
              <Label htmlFor="github-scope-organization">{t("githubScopeOrganization")}</Label>
            </div>
            <div className="flex items-center gap-2">
              <RadioGroupItem id="github-scope-repositories" value="repositories" />
              <Label htmlFor="github-scope-repositories">{t("githubScopeRepositories")}</Label>
            </div>
          </RadioGroup>
          {values.githubScope === "organization" ? (
            <TextField
              id="github-organization"
              label={t("githubOrganization")}
              hint={t("githubOrganizationHint")}
              autoComplete="off"
              spellCheck={false}
              placeholder="acme"
              value={values.organization}
              onChange={(value) => change("organization", value)}
              error={errors["config.organization"]}
            />
          ) : (
            <Field data-invalid={repositoriesError ? true : undefined}>
              <FieldLabel htmlFor="github-repositories">{t("githubRepositories")}</FieldLabel>
              <Textarea
                id="github-repositories"
                rows={5}
                spellCheck={false}
                autoComplete="off"
                className="font-mono"
                placeholder={"acme/website\nacme/handbook"}
                value={values.repositories}
                aria-invalid={repositoriesError ? true : undefined}
                aria-describedby={describedBy("github-repositories", true, repositoriesError)}
                onChange={(event) => change("repositories", event.target.value)}
              />
              <FieldDescription id="github-repositories-hint">{t("githubRepositoriesHint")}</FieldDescription>
              {repositoriesError ? (
                <FieldError id="github-repositories-error">{repositoriesError}</FieldError>
              ) : null}
            </Field>
          )}
        </FieldSet>
        <SecretField
          id="github-token"
          label={t("githubToken")}
          stored={hint !== null}
          hint={hint}
          description={t("githubTokenHint")}
          value={values.token}
          onChange={(value) => change("token", value)}
          error={errors["secrets.token"]}
        />
      </CardContent>
    </Card>
  );
}

function HubSpotCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const config = source?.kind === "hubspot" ? source.config : null;
  const hint = config?.accessTokenHint ?? null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("hubspotTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("hubspotHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <section
          className="bg-muted/50 grid gap-2 rounded-lg border p-4 text-sm"
          aria-labelledby="hubspot-scopes"
        >
          <h3 id="hubspot-scopes" className="font-medium">
            {t("hubspotScopes")}
          </h3>
          <ul className="flex flex-wrap gap-2">
            {HUBSPOT_SCOPES.map((scope) => (
              <li key={scope}>
                <code className="bg-background rounded-md border px-2 py-1 font-mono text-xs">{scope}</code>
              </li>
            ))}
          </ul>
        </section>
        {(["segments", "marketingEvents"] as const).map((field) => {
          const label = t(field === "segments" ? "hubspotSegments" : "hubspotMarketingEvents");
          const description = (
            <span className="wrap-anywhere">
              {t(field === "segments" ? "hubspotSegmentsHint" : "hubspotMarketingEventsHint")}
            </span>
          );
          const id = "hubspot-" + field;
          if (config && config[field] === undefined) {
            return (
              <Field key={field}>
                <FieldLabel htmlFor={id}>{label}</FieldLabel>
                <NativeSelect
                  id={id}
                  aria-describedby={id + "-hint"}
                  value={String(values[field] ?? "previous")}
                  onChange={({ target }) =>
                    change(field, target.value === "previous" ? undefined : target.value === "true")
                  }
                >
                  <NativeSelectOption value="previous">{t("hubspotPrevious")}</NativeSelectOption>
                  <NativeSelectOption value="true">{t("hubspotInclude")}</NativeSelectOption>
                  <NativeSelectOption value="false">{t("hubspotExclude")}</NativeSelectOption>
                </NativeSelect>
                <FieldDescription id={id + "-hint"}>{description}</FieldDescription>
              </Field>
            );
          }
          return (
            <SwitchField
              key={field}
              id={id}
              label={label}
              hint={description}
              checked={values[field] ?? false}
              onChange={(checked) => change(field, checked)}
            />
          );
        })}
        <SecretField
          id="hubspot-token"
          label={t("accessToken")}
          stored={hint !== null}
          hint={hint}
          placeholder="pat-…"
          value={values.accessToken}
          onChange={(value) => change("accessToken", value)}
          error={errors["secrets.accessToken"]}
        />
      </CardContent>
    </Card>
  );
}

function TallyCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const hint = source?.kind === "tally" ? source.config.apiKeyHint : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("tallyTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("tallyHelp")}</CardDescription>
      </CardHeader>
      <CardContent>
        <SecretField
          id="tally-key"
          label={t("apiKey")}
          stored={hint !== null}
          hint={hint}
          placeholder="tly-…"
          value={values.apiKey}
          onChange={(value) => change("apiKey", value)}
          error={errors["secrets.apiKey"]}
        />
      </CardContent>
    </Card>
  );
}

function MailerLiteCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const hint = source?.kind === "mailerlite" ? source.config.accessTokenHint : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("mailerliteTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("mailerliteHelp")}</CardDescription>
      </CardHeader>
      <CardContent>
        <SecretField
          id="mailerlite-token"
          label={t("apiToken")}
          stored={hint !== null}
          hint={hint}
          value={values.accessToken}
          onChange={(value) => change("accessToken", value)}
          error={errors["secrets.accessToken"]}
        />
      </CardContent>
    </Card>
  );
}

function NotionCard({ values, change, errors, source }: Part & { source?: Source }) {
  const t = useT(messages);
  const hint = source?.kind === "notion" ? source.config.tokenHint : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("notionTitle")}</h2>
        </CardTitle>
        <CardDescription>{t("notionHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <ol className="text-muted-foreground grid list-decimal gap-2 pl-5 text-sm">
          <li>{t("notionStep1")}</li>
          <li>{t("notionStep2")}</li>
          <li>{t("notionStep3")}</li>
        </ol>
        <SecretField
          id="notion-token"
          label={t("notionToken")}
          stored={hint !== null}
          hint={hint}
          description={t("notionTokenHint")}
          placeholder="ntn_…"
          value={values.notionToken}
          onChange={(value) => change("notionToken", value)}
          error={errors["secrets.token"]}
        />
      </CardContent>
    </Card>
  );
}

/** The first message about a list's entries, naming the entry it is about. */
function listError(
  errors: FieldErrors,
  field: string,
  entries: string[],
  name: (entry: string, message: string) => string,
) {
  const key = Object.keys(errors).find((item) => item === field || item.startsWith(`${field}.`));
  if (!key) return undefined;
  const entry = key === field ? undefined : entries[Number(key.slice(field.length + 1))];
  return entry === undefined ? errors[key] : name(entry, errors[key]!);
}

/** Files to leave out: Google Drive and S3 buckets by type, folder and size; Notion's files by type. */
function SkipCard({ values, change, errors, notion }: Part & { notion: boolean }) {
  const t = useT(messages);
  const named = (item: string, message: string) => t("skipEntryError", { item, message });
  const typesError = listError(errors, "config.skip.fileTypes", fileTypesOf(values.skipFileTypes), named);
  const foldersError = listError(errors, "config.skip.folders", linesOf(values.skipFolders), named);
  const sizeError = errors["config.skip.largerThan"];
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("skipTitle")}</h2>
        </CardTitle>
        <CardDescription>{notion ? t("skipHelpNotion") : t("skipHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <SwitchField
          id="skip-videos"
          label={t("skipVideos")}
          hint={t("skipVideosHint")}
          checked={values.skipVideos}
          onChange={(checked) => change("skipVideos", checked)}
        />
        <TextField
          id="skip-file-types"
          label={t("skipFileTypes")}
          hint={t("skipFileTypesHint")}
          placeholder="psd, iso, zip"
          autoComplete="off"
          spellCheck={false}
          value={values.skipFileTypes}
          onChange={(value) => change("skipFileTypes", value)}
          error={typesError}
        />
        {notion ? null : (
          <>
            <Field data-invalid={foldersError ? true : undefined}>
              <FieldLabel htmlFor="skip-folders">{t("skipFolders")}</FieldLabel>
              <Textarea
                id="skip-folders"
                rows={3}
                autoComplete="off"
                spellCheck={false}
                placeholder={"Raw footage\nMarketing/Archive"}
                value={values.skipFolders}
                aria-invalid={foldersError ? true : undefined}
                aria-describedby={describedBy("skip-folders", true, foldersError)}
                onChange={(event) => change("skipFolders", event.target.value)}
              />
              <FieldDescription id="skip-folders-hint">{t("skipFoldersHint")}</FieldDescription>
              {foldersError ? <FieldError id="skip-folders-error">{foldersError}</FieldError> : null}
            </Field>
            <Field data-invalid={sizeError ? true : undefined}>
              <FieldLabel htmlFor="skip-larger-than">{t("skipLargerThan")}</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="skip-larger-than"
                  inputMode="decimal"
                  autoComplete="off"
                  className="w-32"
                  value={values.skipLargerThan}
                  aria-invalid={sizeError ? true : undefined}
                  aria-describedby={describedBy("skip-larger-than", true, sizeError)}
                  onChange={(event) => change("skipLargerThan", event.target.value)}
                />
                <NativeSelect
                  aria-label={t("skipUnit")}
                  value={values.skipUnit}
                  onChange={(event) => change("skipUnit", event.target.value as SizeUnit)}
                >
                  {Object.keys(SIZE_UNITS).map((unit) => (
                    <NativeSelectOption key={unit} value={unit}>
                      {unit}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <FieldDescription id="skip-larger-than-hint">{t("skipLargerThanHint")}</FieldDescription>
              {sizeError ? <FieldError id="skip-larger-than-error">{sizeError}</FieldError> : null}
            </Field>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Adds a source of a kind, or changes one (`source`). */
export function SourceForm({ kind, source }: { kind: SourceKind; source?: Source }) {
  const t = useT(messages);
  const navigate = useNavigate();
  const timezone = useQuery(targetQuery()).data?.timezone;
  const create = useCreateSource();
  const update = useUpdateSource();
  const mutation = source ? update : create;
  const [values, setValues] = useState(() => initialValues(source));
  const [checked, setChecked] = useState<FieldErrors>({});
  const [token, setToken] = useState<{ id: string; token: string } | null>(null);
  const errors = { ...serverFieldErrors(mutation.error), ...checked };
  const change: Change = (key, value) => setValues((current) => ({ ...current, [key]: value }));

  // Messages no field shows: a failed request without fields, or fields this form lacks.
  const formMessages = [
    ...(mutation.error && !(mutation.error instanceof ApiError && mutation.error.fields)
      ? [mutation.error.message]
      : []),
    ...otherErrors(errors, SHOWN),
  ];
  if (formMessages.length === 0 && Object.keys(errors).length > 0) formMessages.push(t("checkFields"));

  const done = (id: string) => void navigate({ to: "/sources/$id", params: { id } });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const input = toSourceInput(kind, values);
    if (source?.monitoring && !input.monitoring) input.monitoring = null;
    const invalid = validate(sourceInputSchema, input);
    setChecked(invalid ?? {});
    if (invalid) return;
    if (source) {
      update.mutate(
        { id: source.id, input },
        {
          onSuccess: (saved) => {
            toast.success(t("saved"));
            done(saved.id);
          },
        },
      );
    } else {
      create.mutate(input, {
        onSuccess: (created) => {
          toast.success(t("created"));
          if (created.token) setToken({ id: created.source.id, token: created.token });
          else done(created.source.id);
        },
      });
    }
  };

  const part = { values, change, errors };
  return (
    <>
      <form noValidate onSubmit={submit} className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>{t("general")}</h2>
            </CardTitle>
            {kind === "app" && !source ? <CardDescription>{t("appText")}</CardDescription> : null}
          </CardHeader>
          <CardContent className="grid gap-6">
            <TextField
              id="source-name"
              label={t("name")}
              hint={t("nameHint")}
              maxLength={100}
              autoComplete="off"
              value={values.name}
              onChange={(value) => change("name", value)}
              error={errors["name"]}
            />
            <SwitchField
              id="source-enabled"
              label={t("enabled")}
              hint={t("enabledHint")}
              checked={values.enabled}
              onChange={(checked) => change("enabled", checked)}
            />
          </CardContent>
        </Card>
        <ScheduleCard {...part} timezone={timezone} />
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>{t("monitoring")}</h2>
            </CardTitle>
            <CardDescription>{t("monitoringHint")}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-5">
            <TextField
              id="health-url"
              type="url"
              label={t("healthUrl")}
              hint={t("healthHint")}
              placeholder="https://app.example.org/health"
              autoComplete="off"
              value={values.healthUrl}
              onChange={(v) => change("healthUrl", v)}
              error={errors["monitoring.healthUrl"]}
            />
            <TextField
              id="preparation-by"
              type="time"
              label={t("preparationBy")}
              hint={t("preparationHint", { zone: timezone ?? t("serverTime") })}
              className="max-w-44"
              value={values.preparationBy}
              onChange={(v) => change("preparationBy", v)}
              error={errors["monitoring.preparationBy"]}
            />
            <SwitchField
              id="critical"
              label={t("critical")}
              hint={t("criticalHint")}
              checked={values.critical}
              onChange={(checked) => change("critical", checked)}
            />
          </CardContent>
        </Card>
        <RetentionCard {...part} />
        {kind === "google_drive" ? <DriveCard {...part} source={source} /> : null}
        {kind === "personio" ? <PersonioCard {...part} source={source} /> : null}
        {kind === "s3_bucket" ? <S3BucketCard {...part} source={source} /> : null}
        {kind === "github" ? <GithubCard {...part} source={source} /> : null}
        {kind === "hubspot" ? <HubSpotCard {...part} source={source} /> : null}
        {kind === "mailerlite" ? <MailerLiteCard {...part} source={source} /> : null}
        {kind === "gmail" ? <GmailCard {...part} source={source} /> : null}
        {kind === "tally" ? <TallyCard {...part} source={source} /> : null}
        {kind === "notion" ? <NotionCard {...part} source={source} /> : null}
        {kind === "google_drive" || kind === "s3_bucket" || kind === "notion" ? (
          <SkipCard {...part} notion={kind === "notion"} />
        ) : null}
        <FormErrors messages={formMessages} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => (source ? done(source.id) : void navigate({ to: "/sources" }))}
          >
            {t("cancel")}
          </Button>
          <Button type="submit" disabled={mutation.isPending}>
            {mutation.isPending ? <Spinner /> : null}
            {source ? t("save") : t("create")}
          </Button>
        </div>
      </form>
      <AgentTokenDialog
        token={token?.token ?? null}
        onDone={() => {
          if (token) done(token.id);
          setToken(null);
        }}
      />
    </>
  );
}
