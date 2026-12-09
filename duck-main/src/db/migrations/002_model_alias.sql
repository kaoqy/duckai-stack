-- 规范图片模型名：历史数据里可能写成 image-2 / gpt-image / dall-e-3 等别名，
-- 统一映射到本服务声明的 id `gpt-image-2`，避免界面与接口出现半截名字。
UPDATE image_asset
   SET model = 'gpt-image-2'
 WHERE lower(model) IN ('image-2', 'image2', 'gpt-image', 'gpt-image-1', 'gpt-image-latest', 'dall-e-3', 'dalle-3', 'gpt-4o-image', 'gpt-4-image');

-- request_log 里也可能存了别名（图片请求的模型名）
UPDATE request_log
   SET model = 'gpt-image-2'
 WHERE kind = 'image'
   AND lower(model) IN ('image-2', 'image2', 'gpt-image', 'gpt-image-1', 'gpt-image-latest', 'dall-e-3', 'dalle-3', 'gpt-4o-image', 'gpt-4-image');
