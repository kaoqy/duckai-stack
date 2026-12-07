'use strict';

/**
 * 极简 multipart/form-data 解析（只为 /v1/images/edits 服务，零依赖）。
 *
 * 支持的场景：
 *   - 多个文件字段（image / image[] / images）
 *   - 普通文本字段（prompt、model、n、size、response_format、aspect_ratio、quality …）
 *   - 每段默认按二进制保存（图片就是二进制，不做字符串转换）
 *
 * 不支持的：嵌套 multipart（multipart/mixed）、quoted-printable 编码、
 * 超出 sizeLimit 的超大 body（直接 413）。
 */

const DEFAULT_LIMIT = 60 * 1024 * 1024;

function boundaryOf(contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!match) return null;
  return (match[1] || match[2] || '').trim();
}

/** 从请求里读出完整 body（受 sizeLimit 限制）。 */
function readBody(req, limit = DEFAULT_LIMIT) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.get('content-length') || 0);
    if (declared > limit) {
      const error = new Error('payload too large');
      error.status = 413;
      error.code = 'ERR_BAD_REQUEST';
      reject(error);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        const error = new Error('payload too large');
        error.status = 413;
        error.code = 'ERR_BAD_REQUEST';
        fail(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('aborted', () => fail(new Error('request aborted')));
  });
}

function parseHeaders(block) {
  const headers = {};
  for (const line of block.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index === -1) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return headers;
}

/**
 * 解析 multipart body。
 * @returns {{fields:Object, files:Array<{field:string, filename:string|null, contentType:string|null, data:Buffer}>}}
 */
function parseMultipart(buffer, boundary) {
  const fields = {};
  const files = [];
  if (!buffer || !boundary) return { fields, files };

  const delimiter = Buffer.from(`--${boundary}`);
  let index = buffer.indexOf(delimiter);
  if (index === -1) return { fields, files };

  while (index !== -1) {
    let cursor = index + delimiter.length;
    // 结束标记：--boundary--
    if (buffer.slice(cursor, cursor + 2).toString('latin1') === '--') break;
    // 跳过 CRLF
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2;

    const headerEnd = buffer.indexOf('\r\n\r\n', cursor);
    if (headerEnd === -1) break;
    const headers = parseHeaders(buffer.slice(cursor, headerEnd).toString('utf8'));

    const nextDelimiter = buffer.indexOf(delimiter, headerEnd + 4);
    if (nextDelimiter === -1) break;
    // 去掉内容末尾的 CRLF（属于分隔符的一部分）
    let dataEnd = nextDelimiter;
    if (buffer[dataEnd - 2] === 0x0d && buffer[dataEnd - 1] === 0x0a) dataEnd -= 2;
    const data = buffer.slice(headerEnd + 4, dataEnd);

    const disposition = headers['content-disposition'] || '';
    const nameMatch = /name="([^"]*)"/i.exec(disposition);
    const filenameMatch = /filename="([^"]*)"/i.exec(disposition);
    const fieldName = nameMatch ? nameMatch[1] : '';
    if (fieldName) {
      const isFile = !!filenameMatch || /multipart/i.test(headers['content-type'] || '');
      if (isFile) {
        files.push({
          field: fieldName,
          filename: filenameMatch ? filenameMatch[1] : null,
          contentType: headers['content-type'] || null,
          data,
        });
      } else {
        const text = data.toString('utf8');
        // 同名多值：image[] 之类，保留第一个或累积成数组
        if (fields[fieldName] === undefined) fields[fieldName] = text;
        else if (Array.isArray(fields[fieldName])) fields[fieldName].push(text);
        else fields[fieldName] = [fields[fieldName], text];
      }
    }

    index = nextDelimiter;
  }

  return { fields, files };
}

module.exports = { boundaryOf, readBody, parseMultipart, DEFAULT_LIMIT };
