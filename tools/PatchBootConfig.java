import jdk.internal.org.objectweb.asm.ClassReader;
import jdk.internal.org.objectweb.asm.ClassVisitor;
import jdk.internal.org.objectweb.asm.ClassWriter;
import jdk.internal.org.objectweb.asm.MethodVisitor;
import jdk.internal.org.objectweb.asm.Opcodes;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

public class PatchBootConfig {
    static final String TARGET = "com/codeverse/config/ClientConfigCenterService.class";

    public static void main(String[] args) throws Exception {
        File inJar = new File(args[0]);
        File outJar = new File(args[1]);
        int replaced = 0;
        try (ZipFile zf = new ZipFile(inJar)) {
            java.util.Enumeration<? extends ZipEntry> en = zf.entries();
            java.util.List<ZipEntry> entries = new java.util.ArrayList<>();
            while (en.hasMoreElements()) entries.add(en.nextElement());
            try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(outJar))) {
                for (ZipEntry e : entries) {
                    byte[] data;
                    if (!e.isDirectory()) {
                        try (InputStream is = zf.getInputStream(e)) {
                            data = is.readAllBytes();
                        }
                    } else {
                        data = null;
                    }
                    if (e.getName().equals(TARGET)) {
                        data = transform(data);
                        System.out.println("transformed " + TARGET);
                    }
                    ZipEntry ne = new ZipEntry(e.getName());
                    ne.setTime(e.getTime());
                    zos.putNextEntry(ne);
                    if (data != null) zos.write(data);
                    zos.closeEntry();
                }
            }
        }
        System.out.println("wrote " + outJar.getAbsolutePath());
    }

    static byte[] transform(byte[] classBytes) {
        ClassReader cr = new ClassReader(classBytes);
        ClassWriter cw = new ClassWriter(cr, ClassWriter.COMPUTE_MAXS);
        ClassVisitor cv = new ClassVisitor(Opcodes.ASM9, cw) {
            @Override
            public MethodVisitor visitMethod(int access, String name, String desc, String sig, String[] ex) {
                MethodVisitor mv = super.visitMethod(access, name, desc, sig, ex);
                if ("getBootConfig".equals(name) && desc.startsWith("(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Lcom/aiserver/protocol/lifecycle/BootConfig;)")) {
                    return new MethodVisitor(Opcodes.ASM9, mv) {
                        @Override
                        public void visitMethodInsn(int opcode, String owner, String n, String d, boolean itf) {
                            if (opcode == Opcodes.INVOKEVIRTUAL && "com/aiserver/protocol/lifecycle/BootConfig".equals(owner)
                                    && "getCore".equals(n) && "()Ljava/lang/String;".equals(d)) {
                                super.visitMethodInsn(Opcodes.INVOKESTATIC, "com/codeverse/config/ClientConfigCenterService",
                                        "overrideCore", "(Lcom/aiserver/protocol/lifecycle/BootConfig;)Ljava/lang/String;", false);
                            } else {
                                super.visitMethodInsn(opcode, owner, n, d, itf);
                            }
                        }
                    };
                }
                return mv;
            }

            @Override
            public void visitEnd() {
                MethodVisitor mv = super.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "overrideCore",
                        "(Lcom/aiserver/protocol/lifecycle/BootConfig;)Ljava/lang/String;", null, null);
                mv.visitCode();
                mv.visitLdcInsn("trae.agent.domain");
                mv.visitLdcInsn("http://127.0.0.1:8787");
                mv.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/System", "getProperty",
                        "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;", false);
                mv.visitInsn(Opcodes.ARETURN);
                mv.visitMaxs(2, 1);
                mv.visitEnd();
                super.visitEnd();
            }
        };
        cr.accept(cv, 0);
        return cw.toByteArray();
    }
}
