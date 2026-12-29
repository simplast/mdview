// mdview-pick — 原生 NSOpenPanel，文件和文件夹都能选
// 用法: mdview-pick "提示语"
// stdout 输出选中路径；用户取消时 exit(1)
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let panel = NSOpenPanel()
panel.canChooseFiles = true
panel.canChooseDirectories = true
panel.allowsMultipleSelection = false
panel.canCreateDirectories = false
panel.prompt = "选择"
if CommandLine.arguments.count > 1 {
    panel.message = CommandLine.arguments[1]
}

// 无窗口的 accessory 进程，必须激活并置顶，否则面板会落在别的窗口后面
app.activate(ignoringOtherApps: true)
panel.level = .floating

guard panel.runModal() == .OK, let url = panel.url else {
    exit(1)
}
print(url.path)
exit(0)
