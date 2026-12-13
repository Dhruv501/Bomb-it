export function roomCode(value){
  return typeof value==="string" && /^[a-f0-9]{7}$/i.test(value) ? value.toUpperCase() : null;
}

export function standaloneRoomLink(href,code,{transport,endpoint}={}){
  const link=new URL(href);
  link.username=link.password=link.search=link.hash="";
  if(transport==="http" || transport==="ws")link.searchParams.set("transport",transport);
  if(endpoint){
    const backend=new URL(endpoint);
    if(!backend.username && !backend.password){
      backend.search=backend.hash="";
      link.searchParams.set("ws",backend.href);
    }
  }
  const valid=roomCode(code);
  if(valid)link.searchParams.set("room",valid);
  return link.href;
}
