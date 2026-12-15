import { defineMessages } from "@/i18n";

export const messages = defineMessages({
  en: {
    title: "Notifications",
    description:
      "Alerts by email and in Slack when a backup fails or is overdue, and a heartbeat for an outside monitor.",
    emailTitle: "Email",
    emailDescription: "Emails the recipients when a backup fails or is overdue, over your SMTP server.",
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
      "The worker calls this URL every 15 minutes while all backups are fine. Point a monitor such as healthchecks.io or Uptime Kuma at it, so it alerts you when the calls stop: when a backup fails, is overdue, or this app is down.",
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
