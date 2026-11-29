/** Presentation only. Never changes points, fixture state, or settlement eligibility. */
export function playerFacingScoringStatus(status:unknown, minutes:unknown=0, message:unknown=""):string {
  switch(String(status||"")){
    case "awaiting-gameweek": return "Waiting for gameweek fixtures.";
    case "awaiting-appearance": return "Waiting for player to take part.";
    case "awaiting-api-football-stats": return Number(minutes)>0?"Provisional points — waiting for final match statistics.":"Waiting for match statistics.";
    case "postponed-outside-gameweek": return "Fixture moved outside this gameweek. No points for this fixture.";
    case "verified": return /departure|outside the premier league/i.test(String(message))?"No eligible Premier League appearance.":/no appearance|did not appear/i.test(String(message))?"Player did not take part in this fixture.":"Match statistics verified.";
    default: return "Player points are awaiting verification.";
  }
}

const providerDetail=/api[-\s]?football|api[-\s]?sports|api\.sports|v3\.football|\bfpl\s+(fallback|feed|api)|provider\s+(identity|error|quota|request|feed|link|statistics)|rate.limit|daily.*(?:quota|request cap)|safety reserve/i;
export function playerFacingProviderMessage(message:string):string {
  if(!providerDetail.test(message))return message;
  const lower=message.toLowerCase();
  if(/postpon|moved outside (?:this |the |gw|gameweek)/.test(lower))return "Fixture moved outside this gameweek. No points for this fixture.";
  if(/no card was minted|reward remains available/.test(lower))return "Player eligibility is being checked. No card was minted; your reward remains available. Please try again shortly.";
  if(/not listed|not eligible|not linked to a current|no longer eligible/.test(lower))return "This player is not currently eligible for this tournament.";
  if(/no appearance|did not appear/.test(lower))return "Player did not take part in this fixture.";
  if(/settlement blocked|no prizes were issued/.test(lower))return "Final match statistics are still being verified. No prizes have been issued.";
  if(/live\/partial|finalization|completed fixture|final match/.test(lower))return "Provisional points — waiting for final match statistics.";
  if(/awaiting.*(?:appearance|take part)|fixture has not produced/.test(lower))return "Waiting for player to take part.";
  if(/saved match|last received|saved data/.test(lower))return "Match updates are delayed. Showing the latest available information.";
  if(/player link|securely linked|identity/.test(lower))return "Player information is awaiting verification.";
  return "Match or player information is temporarily unavailable. Please try again shortly.";
}

// Only human-readable diagnostic fields are transformed. IDs, scores, machine
// status codes, image URLs, stat objects and provider identity metadata stay intact.
const messageKey=/^(?:message|error|warning|detail|details|reason|reasons|explanation|identityMessage|fixtureMessage|statusMessage|providerMessage|providerError|eligibilityMessage|selectionMessage|scoreMessage)$/i;
export function publicProviderPayload(value:any):any {
  if(Array.isArray(value))return value.map(publicProviderPayload);
  if(value==null||typeof value!=="object"||value instanceof Date)return value;
  if(Object.getPrototypeOf(value)!==Object.prototype && Object.getPrototypeOf(value)!==null)return value;
  const out:Record<string,any>=Object.create(null);
  for(const [key,child] of Object.entries(value)){
    if(key==="identityMessage"&&typeof child==="string"&&value.identityStatus){
      out[key]=playerFacingScoringStatus(value.identityStatus,value.minutes??value.minutesPlayed,child);
    }else if(messageKey.test(key)&&typeof child==="string"){
      out[key]=playerFacingProviderMessage(child);
    }else if(messageKey.test(key)&&Array.isArray(child)){
      out[key]=child.map(item=>typeof item==="string"?playerFacingProviderMessage(item):publicProviderPayload(item));
    }else out[key]=publicProviderPayload(child);
  }
  return out;
}
