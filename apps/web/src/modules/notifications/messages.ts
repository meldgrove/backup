import { defineMessages } from "@/i18n";

export const messages = defineMessages({
  en: {
    title: "Notifications",
    description:
      "Email and Slack alerts for backups, preparation and service availability, plus a heartbeat for an outside monitor.",
    emailTitle: "Email",
    emailDescription: "Send alerts to the recipients through the SMTP server.",
    emailEnabled: "Send alert emails",
    host: "SMTP server",
    port: "Port",
    security: "Security",
    securityTls: "TLS",
    securityStarttls: "STARTTLS",
    securityNone: "None",
    securityHint: "TLS usually uses port 465, STARTTLS port 587.",
    username: "Username",
    password: "Password",
    from: "From",
    fromHint: "The sender's address, e.g. backup@example.org.",
    recipients: "Recipients",
    recipientsHint: "One email address per line.",
    recovery: "Also alert when a source is back to normal",
    testEmail: "Send test email",
    slackTitle: "Slack",
    slackDescription:
      "Posts the same alerts to a Slack channel, or sends them to one member, with this server's Slack app.",
    slackUnavailable:
      "This server has no Slack app yet: whoever runs it sets SLACK_BOT_TOKEN. Until then, nothing goes to Slack.",
    slackId: "Slack ID",
    slackIdHint:
      "A channel ID (at the bottom of the channel's details) or a member ID (in the menu of their profile: Copy member ID). Invite the app to the channel. Empty: no Slack alerts.",
    testSlack: "Send test message",
    heartbeatTitle: "Heartbeat",
    heartbeatDescription:
      "The worker calls this URL every 15 minutes while backups and monitored services are healthy. An outside monitor such as healthchecks.io or Uptime Kuma can alert when calls stop, including when Backup goes down.",
    heartbeatUrl: "Heartbeat URL",
    heartbeatUrlHint: "Empty: no heartbeat.",
    testHeartbeat: "Test heartbeat",
    lastCall: "Last call",
    lastCallOk: "Succeeded",
    lastCallFailed: "Failed",
    noCall: "Not called yet.",
    save: "Save",
    saved: "Saved",
    unsaved: "Save your changes first: tests use the saved settings.",
    checkFields: "Check the highlighted fields.",
  },
});
