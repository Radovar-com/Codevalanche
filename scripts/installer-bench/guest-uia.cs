using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

namespace InstallerBench {
    public static class GuestUi {
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr GetLastActivePopup(IntPtr window);
        [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr window);
        [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr dialog, int id);
        [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr window, StringBuilder className, int capacity);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr size, string text,
            uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr size, StringBuilder text,
            uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);

        private static bool Visible(AutomationElement.AutomationElementInformation info) {
            var bounds = info.BoundingRectangle;
            return !info.IsOffscreen && !bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0;
        }

        public static AutomationElement Find(IntPtr window, string name, string kind, string id) {
            return FindWithin(AutomationElement.FromHandle(window), name, kind, false, id);
        }

        public static AutomationElement FindWithin(AutomationElement root, string name, string kind, bool unique, string id = null) {
            var condition = new PropertyCondition(
                String.IsNullOrEmpty(id) ? AutomationElement.NameProperty : AutomationElement.AutomationIdProperty,
                String.IsNullOrEmpty(id) ? name : id, PropertyConditionFlags.IgnoreCase);
            AutomationElement match = null;
            foreach (AutomationElement node in root.FindAll(TreeScope.Descendants, condition)) {
                try {
                    var info = node.Current;
                    if (Visible(info) && info.IsEnabled && (String.IsNullOrEmpty(kind) || info.ControlType.ProgrammaticName == "ControlType." + kind)) {
                        if (!unique) return node;
                        if (match != null) return null;
                        match = node;
                    }
                } catch (ElementNotAvailableException) {}
            }
            return match;
        }

        private static void Front(IntPtr owner) {
            var window = GetLastActivePopup(owner);
            if (window == IntPtr.Zero) window = owner;
            if (GetForegroundWindow() == window) return;
            SetForegroundWindow(window);
            if (GetForegroundWindow() == window) return;
            // The logon command may be hidden and have no foreground allowance.
            keybd_event(0x12, 0, 0, UIntPtr.Zero);
            keybd_event(0x12, 0, 2, UIntPtr.Zero);
            SetForegroundWindow(window);
            Thread.Sleep(150);
            if (GetForegroundWindow() != window) throw new InvalidOperationException("Could not focus the guest app or its modal dialog.");
        }

        public static void Click(IntPtr window, AutomationElement node) {
            Front(window);
            object pattern;
            if (node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) {
                ((InvokePattern)pattern).Invoke();
                return;
            }
            System.Windows.Point point;
            if (!node.TryGetClickablePoint(out point)) {
                var bounds = node.Current.BoundingRectangle;
                point = new System.Windows.Point(bounds.X + bounds.Width / 2, bounds.Y + bounds.Height / 2);
            }
            if (!SystemInformation.VirtualScreen.Contains((int)point.X, (int)point.Y) ||
                !SetCursorPos((int)point.X, (int)point.Y))
                throw new InvalidOperationException("UI Automation target has no point on the guest display.");
            mouse_event(2, 0, 0, 0, UIntPtr.Zero);
            mouse_event(4, 0, 0, 0, UIntPtr.Zero);
        }

        public static string Value(AutomationElement node) {
            object pattern;
            return node != null && node.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)
                ? ((ValuePattern)pattern).Current.Value : null;
        }

        public static bool? Selected(AutomationElement node) {
            object pattern;
            return node != null && node.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)
                ? (bool?)((SelectionItemPattern)pattern).Current.IsSelected : null;
        }

        public static void SetFolder(IntPtr window, AutomationElement field, string path) {
            Front(window);
            field.SetFocus();
            ((ValuePattern)field.GetCurrentPattern(ValuePattern.Pattern)).SetValue(path);
        }

        private static IntPtr NativeFolderControl(IntPtr owner, AutomationElement dialog, AutomationElement control,
                int id, string expectedClass) {
            IntPtr dialogWindow = new IntPtr(dialog.Current.NativeWindowHandle);
            if (dialogWindow == IntPtr.Zero || dialogWindow != GetLastActivePopup(owner))
                throw new InvalidOperationException("The expected folder dialog is not the app's active popup.");
            IntPtr handle = new IntPtr(control.Current.NativeWindowHandle);
            if (handle == IntPtr.Zero) handle = GetDlgItem(dialogWindow, id);
            var nativeClass = new StringBuilder(64);
            if (!IsChild(dialogWindow, handle) || GetDlgCtrlID(handle) != id ||
                GetClassName(handle, nativeClass, nativeClass.Capacity) == 0 ||
                !String.Equals(nativeClass.ToString(), expectedClass, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The folder dialog control did not expose its expected native handle and class.");
            return handle;
        }

        public static string SetNativeFolder(IntPtr owner, AutomationElement dialog, AutomationElement field, string path) {
            Front(owner);
            var handle = NativeFolderControl(owner, dialog, field, 1152, "Edit");
            const uint abortIfHung = 0x0002, timeoutMs = 2000;
            const uint setText = 0x000C, getText = 0x000D;
            IntPtr result;
            if (SendMessageTimeout(handle, setText, IntPtr.Zero, path, abortIfHung, timeoutMs, out result) == IntPtr.Zero ||
                result == IntPtr.Zero)
                throw new InvalidOperationException("The native folder field did not accept text.");
            var value = new StringBuilder(path.Length + 2);
            if (SendMessageTimeout(handle, getText, new IntPtr(value.Capacity), value, abortIfHung, timeoutMs, out result) == IntPtr.Zero)
                throw new InvalidOperationException("The native folder field did not return its text.");
            return value.ToString();
        }

        public static void AcceptNativeFolder(IntPtr owner, AutomationElement dialog, AutomationElement button) {
            Front(owner);
            var handle = NativeFolderControl(owner, dialog, button, 1, "Button");
            const uint buttonClick = 0x00F5;
            if (!PostMessage(handle, buttonClick, IntPtr.Zero, IntPtr.Zero))
                throw new InvalidOperationException("The native Select Folder action could not be invoked.");
        }

        public static void PasteDraft(IntPtr window, AutomationElement edit, string draft) {
            Click(window, edit);
            Thread.Sleep(120);
            if (!edit.Equals(AutomationElement.FocusedElement))
                throw new InvalidOperationException("The draft composer did not receive focus.");
            Clipboard.SetText(draft);
            SendKeys.SendWait("^v");
        }

        public static string[] Rows(IntPtr window) {
            var rows = new List<string> { "type\tenabled\tname\tid\tbounds" };
            // UIA performs the visible filter before this walk crosses the process boundary.
            var visible = new PropertyCondition(AutomationElement.IsOffscreenProperty, false);
            foreach (AutomationElement node in AutomationElement.FromHandle(window).FindAll(TreeScope.Subtree, visible)) {
                try {
                    var data = node.Current;
                    if (!Visible(data) || (data.Name.Length == 0 && data.AutomationId.Length == 0 && data.ControlType != ControlType.Edit)) continue;
                    rows.Add(data.ControlType.ProgrammaticName + "\t" + data.IsEnabled + "\t" +
                        data.Name.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ') + "\t" +
                        data.AutomationId + "\t" + data.BoundingRectangle);
                    if (rows.Count == 900) break;
                } catch (ElementNotAvailableException) {}
            }
            return rows.ToArray();
        }

        public static void Screenshot(IntPtr window, string path) {
            Front(window);
            var box = AutomationElement.FromHandle(window).Current.BoundingRectangle;
            var bounds = Rectangle.Intersect(SystemInformation.VirtualScreen,
                new Rectangle((int)box.X, (int)box.Y, (int)box.Width, (int)box.Height));
            if (bounds.IsEmpty) throw new InvalidOperationException("App window is outside the guest display.");
            using (var image = new Bitmap(bounds.Width, bounds.Height)) {
                using (var graphics = Graphics.FromImage(image))
                    graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
                image.Save(path, ImageFormat.Png);
            }
        }
    }
}
