declare module "mailparser" {
  export interface ParsedMailAddressList { text: string }
  export interface ParsedMail {
    from?: ParsedMailAddressList;
    to?: ParsedMailAddressList | ParsedMailAddressList[];
    subject?: string;
    date?: Date;
    messageId?: string;
    text?: string;
    html?: string | false;
  }
  export function simpleParser(source: Buffer | string): Promise<ParsedMail>;
}
