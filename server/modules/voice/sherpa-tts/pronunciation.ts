/** Kokoro's bundled lexicon has "git" and "hub" and all 26 individual letters, but
 * skips GitHub/npm/PR/API as out-of-vocabulary words. Change only native phoneme input:
 * the transcript, MCP summary, notification, and any audited text remain untouched. */
const terms: Record<string, string> = { github: 'git hub', npm: 'n p m', ci: 'c i', pr: 'p r', api: 'a p i' };
const digits = '零一二三四五六七八九';
function versionPart(part: string): string {
  const n = Number(part);
  if (part.length === 2 && part[0] !== '0') {
    return (n < 20 ? '' : digits[Math.floor(n / 10)]) + '十' + (n % 10 ? digits[n % 10] : '');
  }
  return [...part].map((d) => digits[Number(d)]).join('');
}
export function kokoroPronunciation(text: string): string {
  return text
    .replace(
      /(?<![a-z0-9_])(github|npm|ci|pr|api)(?![a-z0-9_])/gi,
      (_, term: string) => ' ' + terms[term.toLowerCase()] + ' ',
    )
    .replace(
      /(?<![a-z0-9_.])(?:v(\d{1,4}(?:\.\d{1,4}){1,3})|(\d{1,4}(?:\.\d{1,4}){2,3}))(?![a-z0-9_.])/gi,
      (_, prefixed: string | undefined, plain: string) =>
        (prefixed ? '版本' : '') + (prefixed ?? plain).split('.').map(versionPart).join('点'),
    );
}

/** Matcha's actual official lexicon has no Latin entries. Never silently discard English. */
export function pronunciationFor(text:string,matcha=false,melo=false):string {
  if (matcha || melo) {
    const translations:Record<string,string> = {github:'吉特哈布',ci:'西艾',pr:'皮阿尔',api:'诶皮艾',npm:'恩皮艾姆'};
    text = text.replace(/(?<![a-z0-9_])(github|npm|ci|pr|api)(?![a-z0-9_])/gi,(_,word:string)=>translations[word.toLowerCase()]);
  }
  const spoken=kokoroPronunciation(text);
  if(matcha && /\p{Script=Latin}/u.test(spoken)) throw Error('unsupported-text');
  return spoken;
}
