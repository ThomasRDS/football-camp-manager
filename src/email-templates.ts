export type RegistrationEmailType = "receipt" | "approved" | "rejected";

export interface RegistrationEmailTemplate {
  subject: string;
  body: string;
}

export const defaultRegistrationEmailTemplates: Record<RegistrationEmailType, RegistrationEmailTemplate> = {
  receipt: {
    subject: "Eingang deiner Camp-Anfrage: {{campTitle}}",
    body: "Hallo {{guardianName}},\n\ndeine Anfrage für {{childName}} bei TeamCamp ist eingegangen.\n\n" +
      "Camp: {{campTitle}}\nOrt: {{campLocation}}\nZeitraum: {{campStartsOn}} bis {{campEndsOn}}\n\n" +
      "Die Anfrage ist noch keine bestätigte Anmeldung. Das Camp-Team prüft sie und meldet sich nach der Entscheidung erneut."
  },
  approved: {
    subject: "Teilnahme bestätigt: {{campTitle}}",
    body: "Hallo {{guardianName}},\n\ndie Anmeldung von {{childName}} für das Camp bei TeamCamp wurde bestätigt.\n\n" +
      "Camp: {{campTitle}}\nOrt: {{campLocation}}\nZeitraum: {{campStartsOn}} bis {{campEndsOn}}\n" +
      "Teilnahmebeitrag: {{fee}}\n\nZahlungsmöglichkeiten:\n{{paymentDetails}}\n\n" +
      "Übermittelte Anmeldedaten:\n{{registrationDetails}}\n\n" +
      "Diese Nachricht enthält auch sensible Angaben, die du im Anmeldeformular ausdrücklich für den E-Mail-Versand freigegeben hast."
  },
  rejected: {
    subject: "Rückmeldung zu deiner Camp-Anfrage: {{campTitle}}",
    body: "Hallo {{guardianName}},\n\ndie Anfrage für {{childName}} bei TeamCamp wurde vom Camp-Team nicht freigegeben.\n\n" +
      "Camp: {{campTitle}}\nOrt: {{campLocation}}\nZeitraum: {{campStartsOn}} bis {{campEndsOn}}\n\n" +
      "Bitte wende dich bei Rückfragen direkt an den Camp-Veranstalter."
  }
};

export const registrationEmailPlaceholders: Record<RegistrationEmailType, Record<string, string>> = {
  receipt: {
    guardianName: "Name der sorgeberechtigten Person",
    childName: "Vor- und Nachname des Kindes",
    campTitle: "Campname",
    campLocation: "Camp-Ort",
    campStartsOn: "Camp-Beginn (TT.MM.JJJJ)",
    campEndsOn: "Camp-Ende (TT.MM.JJJJ)"
  },
  approved: {
    guardianName: "Name der sorgeberechtigten Person",
    childName: "Vor- und Nachname des Kindes",
    campTitle: "Campname",
    campLocation: "Camp-Ort",
    campStartsOn: "Camp-Beginn (TT.MM.JJJJ)",
    campEndsOn: "Camp-Ende (TT.MM.JJJJ)",
    fee: "Teilnahmebeitrag",
    paymentDetails: "Zahlungsinformationen",
    registrationDetails: "Bei der Anmeldung angegebene Daten"
  },
  rejected: {
    guardianName: "Name der sorgeberechtigten Person",
    childName: "Vor- und Nachname des Kindes",
    campTitle: "Campname",
    campLocation: "Camp-Ort",
    campStartsOn: "Camp-Beginn (TT.MM.JJJJ)",
    campEndsOn: "Camp-Ende (TT.MM.JJJJ)"
  }
};

export function renderEmailTemplate(
  template: RegistrationEmailTemplate,
  values: Record<string, string>
): RegistrationEmailTemplate {
  const render = (text: string) => text.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g,
    (_match, key: string) => values[key] ?? "");
  return { subject: render(template.subject), body: render(template.body) };
}
