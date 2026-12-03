#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 Windows 包里的启动/安装脚本（.bat 用 GBK 编码，避免中文乱码）。

由 deploy/build-windows-offline.sh 调用，也可以单独执行：
    python3 deploy/windows/gen_scripts.py <输出目录>
"""
import sys
import pathlib

BAT = {}

BAT['启动服务.bat'] = r'''@echo off
rem 订单毛利汇总表工具 - 后台服务（由计划任务调用）
cd /d "%~dp0"
set NODE_ENV=production
set PORT=8080
set HOST=0.0.0.0
set DATA_DIR=%~dp0data
set PYTHON_BIN=%~dp0runtime\python\python.exe
if not exist "%~dp0data" mkdir "%~dp0data"
"%~dp0runtime\node\node.exe" "%~dp0app\src\server.js" >> "%~dp0data\server.log" 2>&1
'''

BAT['启动(前台运行).bat'] = r'''@echo off
title 订单毛利汇总表工具
cd /d "%~dp0"
set NODE_ENV=production
set PORT=8080
set HOST=0.0.0.0
set DATA_DIR=%~dp0data
set PYTHON_BIN=%~dp0runtime\python\python.exe
if not exist "%~dp0data" mkdir "%~dp0data"

echo.
echo   订单毛利汇总表工具 正在启动...
echo.
start "" http://localhost:8080
echo   关闭这个窗口就会停止服务。
echo.
"%~dp0runtime\node\node.exe" "%~dp0app\src\server.js"
pause
'''

BAT['安装服务(右键以管理员身份运行).bat'] = r'''@echo off
chcp 936 >nul
title 安装 - 订单毛利汇总表工具
cd /d "%~dp0"

net session >nul 2>&1
if not %errorlevel%==0 (
  echo.
  echo   请右键这个文件，选择“以管理员身份运行”。
  echo.
  pause
  exit /b 1
)

if not exist "%~dp0data" mkdir "%~dp0data"

echo [1/3] 放行防火墙 8080 端口...
netsh advfirewall firewall delete rule name="GP订单毛利汇总表工具" >nul 2>&1
netsh advfirewall firewall add rule name="GP订单毛利汇总表工具" dir=in action=allow protocol=TCP localport=8080 >nul

echo [2/3] 注册开机自启...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$n='GP订单毛利汇总表工具'; $a=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c \"%~dp0启动服务.bat\"'; $t=New-ScheduledTaskTrigger -AtStartup; Register-ScheduledTask -TaskName $n -Action $a -Trigger $t -User 'SYSTEM' -RunLevel Highest -Force | Out-Null"

echo [3/3] 立即启动...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-ScheduledTask -TaskName 'GP订单毛利汇总表工具'" >nul 2>&1
timeout /t 4 >nul

set IP=
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do set IP=%%a
set IP=%IP: =%

echo.
echo   ============================================
echo    安装完成
echo.
echo    本机访问：   http://localhost:8080
if not "%IP%"=="" echo    同事访问：   http://%IP%:8080
echo.
echo    把这个地址发给同事即可，他们不需要装任何东西。
echo   ============================================
echo.

if not "%IP%"=="" (
  > "%~dp0同事访问地址.url" echo [InternetShortcut]
  >>"%~dp0同事访问地址.url" echo URL=http://%IP%:8080
)

start "" "http://localhost:8080"
pause
'''

BAT['卸载服务(右键以管理员身份运行).bat'] = r'''@echo off
chcp 936 >nul
title 卸载 - 订单毛利汇总表工具
cd /d "%~dp0"

net session >nul 2>&1
if not %errorlevel%==0 (
  echo   请右键这个文件，选择“以管理员身份运行”。
  pause
  exit /b 1
)

echo 正在停止并删除计划任务...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-ScheduledTask -TaskName 'GP订单毛利汇总表工具' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName 'GP订单毛利汇总表工具' -Confirm:$false -ErrorAction SilentlyContinue"
netsh advfirewall firewall delete rule name="GP订单毛利汇总表工具" >nul 2>&1
del /q "%~dp0同事访问地址.url" >nul 2>&1

echo.
echo   已卸载。data 目录里的历史数据和日志保留，可手动删除。
echo.
pause
'''

USAGE = '''订单毛利汇总表 · 使用说明

一、打开
   浏览器输入：  http://服务器IP:8080
   （或双击“同事访问地址.url”）

二、每月维护一次
   1. 建一个当月文件夹，把这几样放进去：
        · 本月所有业务下单合同
        · 本月所有核价单（文件名里要带订单号，如 26366单 FL-SUB 150W...）
        · PMC维护数据（共享文档另存一份最新版）
        · 上一版的订单毛利汇总表
   2. 打开网页，把整个文件夹拖进去
   3. 先勾选“只预演不生成”，点开始，看四个数字：
        新增 / 补齐 / 跳过 / 差异
      差异不为 0 时先别生成，找财务确认。
   4. 取消勾选，正式生成，点“下载汇总表”
   5. 另存为 订单毛利汇总表_YYYYMMDD.xlsx 归档

三、颜色说明
   黄色 = 待补（缺 PMC 或核价单），下次补上传会自动回填
   红色 = 缺必填项（数量/单价/货号），要去合同里补

四、注意
   · 旧汇总表每次都要带，不带就等于从空白表重建，历史会丢
   · PMC 一定要另存副本，不要直接读共享盘上的在线文件
   · 跑两遍结果一样，不会重复
   · 文件都只在本机/内网处理，不会外传

五、出问题
   看服务器上的 data\\server.log
'''


def main():
    out = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else '.')
    out.mkdir(parents=True, exist_ok=True)
    for name, content in BAT.items():
        (out / name).write_bytes(content.replace('\n', '\r\n').encode('gbk'))
    (out / '使用说明.txt').write_text(USAGE, encoding='utf-8-sig')
    print('生成 %d 个脚本 -> %s' % (len(BAT) + 1, out))


if __name__ == '__main__':
    main()
