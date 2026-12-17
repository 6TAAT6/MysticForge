"""仅标识可由工具调用方修正的读取起点和大小，不代表权限或文件状态。"""


class ReadParameterError(ValueError):
    """调整读取参数即可继续，无需用户重新授权。"""
