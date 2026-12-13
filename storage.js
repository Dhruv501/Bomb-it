import {mkdirSync,readFileSync,readdirSync,writeFileSync,renameSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";

// The local HTTP server serializes each synchronous revision check and replacement.
export function roomStore(directory) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  function read(code) {
    try { return JSON.parse(readFileSync(join(directory,code+".json"),"utf8")); }
    catch(error) { if(error.code==="ENOENT")return null; throw error; }
  }
  function save(code,room,expires,revision) {
    const path=join(directory,code+".json");
    const temporary=path+"."+randomUUID()+".tmp";
    try {
      writeFileSync(temporary,JSON.stringify({state:JSON.stringify(room),expires,revision}),{mode:0o600,flag:"wx"});
      renameSync(temporary,path);
    } finally {
      try { unlinkSync(temporary); } catch(error) { if(error.code!=="ENOENT")throw error; }
    }
    return true;
  }
  return {
    read,
    cleanup(time) {
      for(const filename of readdirSync(directory)){
        if(!/^[A-F0-9]{7}\.json$/.test(filename))continue;
        const code=filename.slice(0,7);
        if(read(code)?.expires<=time)unlinkSync(join(directory,filename));
      }
    },
    insert(code,room,expires) { return !read(code) && save(code,room,expires,0); },
    write(code,revision,room,expires) { return read(code)?.revision===revision && save(code,room,expires,revision+1); }
  };
}
