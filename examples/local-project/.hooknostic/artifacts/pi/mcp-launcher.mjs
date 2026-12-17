const require = globalThis.process.getBuiltinModule("node:module").createRequire(import.meta.url);
var Fe=Object.create;var H=Object.defineProperty;var We=Object.getOwnPropertyDescriptor;var ze=Object.getOwnPropertyNames;var Me=Object.getPrototypeOf,He=Object.prototype.hasOwnProperty;var h=(e=>typeof require<"u"?require:typeof Proxy<"u"?new Proxy(e,{get:(n,t)=>(typeof require<"u"?require:n)[t]}):e)(function(e){if(typeof require<"u")return require.apply(this,arguments);throw Error('Dynamic require of "'+e+'" is not supported')});var u=(e,n)=>()=>{try{return n||e((n={exports:{}}).exports,n),n.exports}catch(t){throw n=0,t}};var Ve=(e,n,t,r)=>{if(n&&typeof n=="object"||typeof n=="function")for(let o of ze(n))!He.call(e,o)&&o!==t&&H(e,o,{get:()=>n[o],enumerable:!(r=We(n,o))||r.enumerable});return e};var Ke=(e,n,t)=>(t=e!=null?Fe(Me(e)):{},Ve(n||!e||!e.__esModule?H(t,"default",{value:e,enumerable:!0}):t,e));var Y=u((Mn,J)=>{J.exports=X;X.sync=Je;var V=h("fs");function Xe(e,n){var t=n.pathExt!==void 0?n.pathExt:process.env.PATHEXT;if(!t||(t=t.split(";"),t.indexOf("")!==-1))return!0;for(var r=0;r<t.length;r++){var o=t[r].toLowerCase();if(o&&e.substr(-o.length).toLowerCase()===o)return!0}return!1}function K(e,n,t){return!e.isSymbolicLink()&&!e.isFile()?!1:Xe(n,t)}function X(e,n,t){V.stat(e,function(r,o){t(r,r?!1:K(o,e,n))})}function Je(e,n){return K(V.statSync(e),e,n)}});var te=u((Hn,ne)=>{ne.exports=Q;Q.sync=Ye;var Z=h("fs");function Q(e,n,t){Z.stat(e,function(r,o){t(r,r?!1:ee(o,n))})}function Ye(e,n){return ee(Z.statSync(e),n)}function ee(e,n){return e.isFile()&&Ze(e,n)}function Ze(e,n){var t=e.mode,r=e.uid,o=e.gid,s=n.uid!==void 0?n.uid:process.getuid&&process.getuid(),c=n.gid!==void 0?n.gid:process.getgid&&process.getgid(),i=parseInt("100",8),d=parseInt("010",8),a=parseInt("001",8),p=i|d,l=t&a||t&d&&o===c||t&i&&r===s||t&p&&s===0;return l}});var oe=u((Kn,re)=>{var Vn=h("fs"),A;process.platform==="win32"||global.TESTING_WINDOWS?A=Y():A=te();re.exports=R;R.sync=Qe;function R(e,n,t){if(typeof n=="function"&&(t=n,n={}),!t){if(typeof Promise!="function")throw new TypeError("callback not provided");return new Promise(function(r,o){R(e,n||{},function(s,c){s?o(s):r(c)})})}A(e,n||{},function(r,o){r&&(r.code==="EACCES"||n&&n.ignoreErrors)&&(r=null,o=!1),t(r,o)})}function Qe(e,n){try{return A.sync(e,n||{})}catch(t){if(n&&n.ignoreErrors||t.code==="EACCES")return!1;throw t}}});var le=u((Xn,fe)=>{var x=process.platform==="win32"||process.env.OSTYPE==="cygwin"||process.env.OSTYPE==="msys",se=h("path"),en=x?";":":",ce=oe(),ie=e=>Object.assign(new Error(`not found: ${e}`),{code:"ENOENT"}),ae=(e,n)=>{let t=n.colon||en,r=e.match(/\//)||x&&e.match(/\\/)?[""]:[...x?[process.cwd()]:[],...(n.path||process.env.PATH||"").split(t)],o=x?n.pathExt||process.env.PATHEXT||".EXE;.CMD;.BAT;.COM":"",s=x?o.split(t):[""];return x&&e.indexOf(".")!==-1&&s[0]!==""&&s.unshift(""),{pathEnv:r,pathExt:s,pathExtExe:o}},ue=(e,n,t)=>{typeof n=="function"&&(t=n,n={}),n||(n={});let{pathEnv:r,pathExt:o,pathExtExe:s}=ae(e,n),c=[],i=a=>new Promise((p,l)=>{if(a===r.length)return n.all&&c.length?p(c):l(ie(e));let m=r[a],O=/^".*"$/.test(m)?m.slice(1,-1):m,y=se.join(O,e),k=!O&&/^\.[\\\/]/.test(e)?e.slice(0,2)+y:y;p(d(k,a,0))}),d=(a,p,l)=>new Promise((m,O)=>{if(l===o.length)return m(i(p+1));let y=o[l];ce(a+y,{pathExt:s},(k,Be)=>{if(!k&&Be)if(n.all)c.push(a+y);else return m(a+y);return m(d(a,p,l+1))})});return t?i(0).then(a=>t(null,a),t):i(0)},nn=(e,n)=>{n=n||{};let{pathEnv:t,pathExt:r,pathExtExe:o}=ae(e,n),s=[];for(let c=0;c<t.length;c++){let i=t[c],d=/^".*"$/.test(i)?i.slice(1,-1):i,a=se.join(d,e),p=!d&&/^\.[\\\/]/.test(e)?e.slice(0,2)+a:a;for(let l=0;l<r.length;l++){let m=p+r[l];try{if(ce.sync(m,{pathExt:o}))if(n.all)s.push(m);else return m}catch{}}}if(n.all&&s.length)return s;if(n.nothrow)return null;throw ie(e)};fe.exports=ue;ue.sync=nn});var pe=u((Jn,_)=>{"use strict";var me=(e={})=>{let n=e.env||process.env;return(e.platform||process.platform)!=="win32"?"PATH":Object.keys(n).reverse().find(r=>r.toUpperCase()==="PATH")||"Path"};_.exports=me;_.exports.default=me});var ge=u((Yn,Ee)=>{"use strict";var de=h("path"),tn=le(),rn=pe();function on(e){let n=Object.keys(e).find(t=>t.toUpperCase()==="PATHEXT");return n?e[n]:void 0}function he(e,n){let t=e.options.env||process.env,r=process.cwd(),o=e.options.cwd!=null,s=o&&process.chdir!==void 0&&!process.chdir.disabled;if(s)try{process.chdir(e.options.cwd)}catch{}let c;try{c=tn.sync(e.command,{path:t[rn({env:t})],pathExt:n?de.delimiter:on(t)})}catch{}finally{s&&process.chdir(r)}return c&&(c=de.resolve(o?e.options.cwd:"",c)),c}function sn(e){return he(e)||he(e,!0)}Ee.exports=sn});var xe=u((Zn,N)=>{"use strict";var cn=/([()\][!^"`<>&|;, *?])/g,an=/[\r\n]/;function P(e){if(an.test(e))throw new TypeError("The command and its arguments cannot contain line breaks when executed through cmd.exe")}function q(e){return e.replace(/%/g,"%%cd:~,%")}function ye(e,n){let t='"',r=0;for(let o of e){if(o==="\\"){r+=1;continue}o==='"'?t+="\\".repeat(r*2)+n:t+="\\".repeat(r)+o,r=0}return`${t}${"\\".repeat(r*2)}"`}function un(e){return P(e),`"${q(e)}"`}function fn(e){return e=`${e}`,P(e),e=ye(e,'\\"'),e=q(e.replace(cn,"^$1")),e}function ln(e){return P(e),`"${q(e)}"`}function mn(e){return e=`${e}`,P(e),q(ye(e,'""'))}N.exports.command=un;N.exports.argument=fn;N.exports.batchCommand=ln;N.exports.batchArgument=mn});var we=u((Qn,ve)=>{"use strict";ve.exports=/^#!(.*)/});var Ne=u((et,Oe)=>{"use strict";var pn=we();Oe.exports=(e="")=>{let n=e.match(pn);if(!n)return null;let[t,r]=n[0].replace(/#! ?/,"").split(" "),o=t.split("/").pop();return o==="env"?r:r?`${o} ${r}`:o}});var Se=u((nt,Te)=>{"use strict";var I=h("fs"),dn=Ne();function hn(e){let t=Buffer.alloc(150),r;try{r=I.openSync(e,"r"),I.readSync(r,t,0,150,0)}catch{}finally{if(r!==void 0)try{I.closeSync(r)}catch{}}return dn(t.toString())}Te.exports=hn});var qe=u((tt,Pe)=>{"use strict";var Ce=h("path"),L=ge(),$=xe(),En=Se(),gn=process.platform==="win32",yn=/\.(?:com|exe)$/i,be=/\.(?:bat|cmd)$/i,Ae=/[.\s]+$/;function xn(e){e.file=L(e);let n=e.file&&En(e.file);return n?(e.args.unshift(e.file),e.command=n,L(e)):e.file}function vn(e,n){if(n)return be.test(n.replace(Ae,""));let t=e.command.replace(Ae,""),r=t!==e.command?L(Object.assign({},e,{command:t})):null;return be.test(r||t)}function wn(e){if(!gn)return e;e.command=e.command.replace(/"/g,"");let n=xn(e),t=!yn.test(n);if(e.options.forceShell||t){e.command=Ce.normalize(e.command),vn(e,n)?(e.command=$.batchCommand(n?Ce.normalize(n):e.command),e.args=e.args.map(o=>$.batchArgument(o))):(e.command=$.command(e.command),e.args=e.args.map(o=>$.argument(o)));let r=[e.command].concat(e.args).join(" ");e.args=["/d","/e:on","/v:off","/s","/c",`"${r}"`],e.command=process.env.comspec||"cmd.exe",e.options.windowsVerbatimArguments=!0}return e}function On(e,n,t){n&&!Array.isArray(n)&&(t=n,n=null),n=n?n.slice(0):[],t=Object.assign({},t);let r={command:e,args:n,options:t,file:void 0,original:{command:e,args:n}};return t.shell?r:wn(r)}Pe.exports=On});var ke=u((rt,je)=>{"use strict";var U=process.platform==="win32";function D(e,n){return Object.assign(new Error(`${n} ${e.command} ENOENT`),{code:"ENOENT",errno:"ENOENT",syscall:`${n} ${e.command}`,path:e.command,spawnargs:e.args})}function Nn(e,n){if(!U)return;let t=e.emit;e.emit=function(r,o){if(r==="exit"){let s=$e(o,n);if(s)return t.call(e,"error",s)}return t.apply(e,arguments)}}function $e(e,n){return U&&e===1&&!n.file?D(n.original,"spawn"):null}function Tn(e,n){return U&&e===1&&!n.file?D(n.original,"spawnSync"):null}je.exports={hookChildProcess:Nn,verifyENOENT:$e,verifyENOENTSync:Tn,notFoundError:D}});var Ie=u((ot,v)=>{"use strict";var Re=h("child_process"),G=qe(),B=ke();function _e(e,n,t){let r=G(e,n,t),o=Re.spawn(r.command,r.args,r.options);return B.hookChildProcess(o,r),o}function Sn(e,n,t){let r=G(e,n,t),o=Re.spawnSync(r.command,r.args,r.options);return o.error=o.error||B.verifyENOENTSync(o.status,r),o}v.exports=_e;v.exports.spawn=_e;v.exports.sync=Sn;v.exports._parse=G;v.exports._enoent=B});var De=Ke(Ie());import{mkdirSync as Ge,readFileSync as An,realpathSync as Pn}from"node:fs";import{dirname as qn,isAbsolute as $n,join as jn,resolve as E,sep as kn}from"node:path";import{fileURLToPath as Rn}from"node:url";function Cn(e){console.error("hooknostic mcp-launcher: cmd.exe, which runs "+e+", cannot pass an argument holding a line break; give the server multi-line text another way, such as a file it reads"),process.exitCode=1}function bn({cwd:e,command:n,args:t,env:r}){let o=r===void 0?{cwd:e,stdio:"inherit"}:{cwd:e,stdio:"inherit",env:r},s;try{s=(0,De.spawn)(n,t,o)}catch(c){if(process.platform==="win32"&&c instanceof TypeError&&/line break/i.test(c.message)&&t.some(i=>/[\r\n]/.test(i)))return Cn(n);throw c}for(let c of["SIGINT","SIGTERM"])process.on(c,()=>s.kill(c));s.on("error",c=>{console.error(c.message),process.exitCode=1}),s.on("exit",(c,i)=>{i?(process.removeAllListeners(i),process.kill(process.pid,i)):process.exitCode=c??1})}var _n="${PLUGIN_ROOT}",In="${PLUGIN_DATA}",Ln="../../..";var Un="mcp-servers.json",Dn=!0,W=qn(Rn(import.meta.url)),w=E(W,Ln);function g(e){console.error("hooknostic mcp-launcher: "+e),process.exit(1)}function Le(e){try{return Pn.native(e)}catch{return E(e)}}function Gn(){let e=process.env.PLUGIN_ROOT,n=process.env.PLUGIN_DATA;if(!(!e||!n||!$n(n)))return Le(e)===Le(w)?n:void 0}var at=Gn(),C=E(W,"../../data");try{Ge(C,{recursive:!0})}catch(e){g("could not create the plugin data directory "+C+": "+e.message)}var b=jn(W,Un),S;try{S=JSON.parse(An(b,"utf8"))}catch(e){g("could not read "+b+": "+e.message)}(S===null||typeof S!="object"||!Array.isArray(S.servers))&&g(b+" declares no servers array");var F=Number(process.argv[2]),f=Number.isInteger(F)?S.servers[F]:void 0;(f===null||typeof f!="object")&&g("no server at index "+JSON.stringify(process.argv[2])+" in "+b);typeof f.command!="string"&&g("server at index "+F+" in "+b+" declares no command");function z(e){let n=e.split(_n).join(w).split(In).join(C);return Dn?n.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,(t,r,o)=>{let s=process.env[r];if(s!==void 0)return s;if(o!==void 0)return o;g("environment variable "+r+" is required by "+t)}):n}var T=f.cwd===void 0||f.cwd==="."?w:f.cwd.startsWith("./")?E(w,f.cwd):E(z(f.cwd)),Bn=f.command.startsWith("./")?E(w,f.command):f.command,Fn=(f.args??[]).map(z),j=Object.assign(Object.create(null),process.env);function M(e,n){if(process.platform==="win32"){let t=e.toUpperCase();for(let o of Object.keys(j))o.toUpperCase()===t&&delete j[o];let r=e.replace(/[a-z]+/g,o=>o.toUpperCase());Wn(r)&&(e=r)}j[e]=n}function Wn(e){return e==="NODE_V8_COVERAGE"?!!process.env.NODE_V8_COVERAGE:e==="NODE_OPTIONS"&&process.permission!==void 0}for(let[e,n]of Object.entries(f.env??{}))M(e,z(n));M("PLUGIN_ROOT",w);M("PLUGIN_DATA",C);var Ue=E(C);if(T===Ue||T.startsWith(Ue+kn))try{Ge(T,{recursive:!0})}catch(e){g("could not create the working directory "+T+": "+e.message)}bn({cwd:T,command:Bn,args:Fn,env:j});

/*!
Bundled package notices

cross-spawn@7.1.2
LICENSE
The MIT License (MIT)

Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

---

hooknostic@0.15.0
LICENSE
Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

---

isexe@2.0.0
which@2.0.2
LICENSE
The ISC License

Copyright (c) Isaac Z. Schlueter and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

path-key@3.1.1
shebang-regex@3.0.0
license
MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

shebang-command@2.0.0
license
MIT License

Copyright (c) Kevin Mårtensson <kevinmartensson@gmail.com> (github.com/kevva)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
