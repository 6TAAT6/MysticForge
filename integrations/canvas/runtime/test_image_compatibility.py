"""用已经生成的原图验证图片库升级，不发模型请求。"""
import io
import json
import sys
from PIL import Image, ImageOps, __version__

with Image.open(sys.argv[1]) as image:
    image.load()
    assert image.format == 'PNG' and image.size == (1254, 1254)
    corrected = ImageOps.exif_transpose(image)
    corrected.thumbnail((256, 256))
    assert corrected.size == (256, 256)
    checked = []
    for format_name in ['PNG', 'JPEG', 'WEBP']:
        target = io.BytesIO()
        corrected.convert('RGB').save(target, format=format_name)
        target.seek(0)
        with Image.open(target) as reopened:
            reopened.load()
            assert reopened.size == (256, 256) and reopened.format == format_name
        checked.append(format_name)
print(json.dumps({'pillow_version': __version__, 'source_dimensions': [1254, 1254], 'thumbnail_dimensions': [256, 256], 'encode_decode_verified': checked}, ensure_ascii=False))
