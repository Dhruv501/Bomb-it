import http from "node:http";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {application} from "./api.js";

import {roomStore} from "./storage.js";
import {fileURLToPath} from "node:url";

export function listen(port = 8080, address = "0.0.0.0", now = Date.now, directory = fileURLToPath(new URL("./.rooms/",import.meta.url))) {
  const store=roomStore(directory);
  const page = readFileSync(new URL("./index.html",import.meta.url),"utf8");
  const assets = Object.fromEntries(["powers","obstacles","pilots"].map(name =>
    ["/assets/"+name+".jpg",readFileSync(new URL("./assets/"+name+".jpg",import.meta.url))]));
  for (const name of ["modes.js","game.js","transport.js","state-sync.js","invite.js"]) {
    assets["/"+name]=readFileSync(new URL(name,import.meta.url));
  }
  const handler = application(store,page,randomUUID,now,assets);
  return http.createServer(async (req,res) => {
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const request = {
        url:new URL(req.url,"http://" + req.headers.host).href,
        method:req.method,
        headers:{get: key => req.headers[key]},
        text: async () => Buffer.concat(chunks).toString()
      };
      const response = await handler(request);
      res.writeHead(response.status,response.headers).end(response.body);
    } catch {
      res.writeHead(500,{"content-type":"application/json"}).end('{"error":"Server error."}');
    }
  }).listen(port,address);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8080);
  listen(port).on("listening", () => console.log("Fuse Circuit running at http://localhost:" + port));
}
